/**
 * The failover engine.
 *
 * One request in, one answer out, ideally without the client noticing a
 * provider died. The rules, in the order they matter:
 *
 * 1. Pre-flight budget. If the registry says Groq allows 8 requests/minute and
 *    this key has already spent 8, we do not send — and we do not burn a
 *    request finding out. Move on to the next key or provider.
 * 2. Breadth-first. Try the best-ranked model of *every* provider in the group
 *    before trying any provider's second model. A group exists because the
 *    models are interchangeable, so spreading beats drilling.
 * 3. Keys are not candidates, they are capacity. Quota is enforced per key, so
 *    a 429 on key #1 says nothing about key #2. Three free accounts on one
 *    provider is three times the daily quota, if the router spends them evenly.
 * 4. Cool down, never retry blindly. A 429 blocks that key for exactly as long
 *    as Retry-After asked. Repeated hard failures escalate to benching.
 */
import { adapterFor } from "./providers/index.ts";
import { geminiToOpenAI } from "./providers/gemini-translate.ts";
import { keysFor } from "./keys.ts";
import { parseRateLimitHeaders } from "./headers.ts";
import { estimateTokens, QuotaBook } from "./quota.ts";
import type { Registry } from "./limits.ts";
import type {
  Attempt,
  ChatRequest,
  FailureKind,
  ModelEntry,
  ModelLimits,
  ProviderEntry,
  UpstreamResult,
} from "./types.ts";

export interface RouterConfig {
  maxAttempts: number;
  cooldownMs: number;
  benchMs: number;
  /** Milliseconds to wait for a slow upstream before moving on. 0 = no timeout. */
  requestTimeoutMs: number;
  /** Attempt providers the registry marks no-longer-free, if the operator insists. */
  allowUnverified: boolean;
}

export const defaultRouterConfig: RouterConfig = {
  maxAttempts: 6,
  cooldownMs: 30_000,
  benchMs: 3_600_000,
  requestTimeoutMs: 30_000,
  allowUnverified: false,
};

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<Response>;

export interface RouteOptions {
  /** Pin to one provider: `?provider=groq` or the `x-openllmrouter-provider` header. */
  forceProvider?: string;
  /** Skip the pre-flight budget check and let the provider say no. */
  ignoreBudget?: boolean;
}

export class NoRouteError extends Error {
  attempts: Attempt[];
  constructor(message: string, attempts: Attempt[]) {
    super(message);
    this.attempts = attempts;
  }
}

type Candidate = { provider: ProviderEntry; model: ModelEntry };

export { Attempt };


export class Router {
  /** Round-robin position per provider, so keys get spent evenly. */
  private keyCursor = new Map<string, number>();

  constructor(
    private registry: Registry,
    private quota: QuotaBook,
    private config: RouterConfig = defaultRouterConfig,
    private fetchImpl: FetchLike = fetch,
  ) {}

  /** Candidate (provider, model) pairs for a client `model` value, in try order. */
  candidates(modelName: string, options: RouteOptions = {}): Candidate[] {
    const resolved = this.registry.resolve(modelName);
    if (!resolved) {
      throw new NoRouteError(`unknown model "${modelName}"; see GET /v1/models`, []);
    }

    const members =
      resolved.kind === "group"
        ? resolved.members
        : [{ provider: resolved.provider, model: resolved.model }];

    const pairs: Candidate[] = [];
    for (const { provider, model } of members) {
      if (options.forceProvider && provider.id !== options.forceProvider) continue;
      if (keysFor(provider).length === 0) continue;
      pairs.push({ provider, model });
    }

    if (options.forceProvider && pairs.length === 0) {
      throw new NoRouteError(
        `provider "${options.forceProvider}" has no configured key for "${modelName}"`,
        [],
      );
    }
    return orderCandidates(pairs);
  }

  async complete(req: ChatRequest, options: RouteOptions = {}): Promise<UpstreamResult> {
    const candidates = this.candidates(req.model, options);
    if (candidates.length === 0) {
      const groups = this.registry.groups().join(", ");
      throw new NoRouteError(
        `no provider available for "${req.model}". Add a key to .env, or ask for one of: ${groups}`,
        [],
      );
    }

    const attempts: Attempt[] = [];
    const tokens = estimateTokens(req);

    for (const { provider, model } of candidates) {
      if (attempts.length >= this.config.maxAttempts) break;

      // Providers the community marked as no longer free are skipped unless the
      // operator opts in: they would waste an attempt on every single request.
      if (provider.status === "no-longer-free" && !this.config.allowUnverified) {
        attempts.push({
          provider: provider.id,
          model: model.id,
          keyIndex: 0,
          status: 0,
          kind: "model_unavailable",
          latencyMs: 0,
          detail: "registry marks this provider as no longer free",
        });
        continue;
      }

      const limits = effectiveLimits(provider, model);
      const keys = keysFor(provider);

      if (options.ignoreBudget) {
        const keyIndex = this.advanceKey(provider.id, keys.length);
        const outcome = await this.tryKey(provider, model, keyIndex, req, tokens, attempts);
        if (outcome) return outcome;
        continue;
      }

      // Try each key that still has budget, most recently-used key last so the
      // load spreads. A 401/403 moves to the next key: a bad key is not a bad
      // provider.
      const orderedKeys = this.keysWithBudget(provider, model, limits, keys.length);
      if (orderedKeys.length === 0) {
        const wait = Math.min(
          ...keys.map((_, i) => this.quota.check(provider, model, limits, i).retryAfterMs ?? 0),
        );
        attempts.push({
          provider: provider.id,
          model: model.id,
          keyIndex: 0,
          status: 0,
          kind: "local_budget",
          latencyMs: 0,
          detail: `all ${keys.length} key(s) over budget (${this.reasonFor(provider, model, limits)}; retry in ${Math.ceil(wait / 1000)}s)`,
          retryAfterMs: wait,
        });
        continue;
      }

      for (const keyIndex of orderedKeys) {
        if (attempts.length >= this.config.maxAttempts) break;
        const outcome = await this.tryKey(provider, model, keyIndex, req, tokens, attempts);
        if (outcome) return outcome;
        // tryKey already recorded the failure; auth failures fall through to
        // the next key, everything else breaks out via the flag below.
        const last = attempts[attempts.length - 1];
        if (!last || last.kind !== "auth_failed") break;
      }
    }

    throw new NoRouteError(describe(req.model, attempts), attempts);
  }

  /**
   * Attempt one (provider, model, key). Returns the result on success, or null
   * after pushing the failed Attempt. Handles the quota bookkeeping so the
   * caller only deals with ordering.
   */
  private async tryKey(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    req: ChatRequest,
    tokens: number,
    attempts: Attempt[],
  ): Promise<UpstreamResult | null> {
    const attempt = await this.attemptOnce(provider, model, keyIndex, req, tokens);
    attempts.push(attempt);

    if (attempt.kind === "ok") {
      this.quota.recordSuccess(provider, model, keyIndex, attempt.status);
      return {
        target: { provider, model, keyIndex, apiKey: keysFor(provider)[keyIndex] },
        status: attempt.status,
        attempts,
        body: attempt.body,
        streamBody: attempt.streamBody,
        latencyMs: attempt.latencyMs,
      };
    }

    const cooldown =
      attempt.kind === "auth_failed" ? this.config.benchMs : this.config.cooldownMs;
    this.quota.recordFailure(provider, model, keyIndex, {
      status: attempt.status,
      kind: attempt.kind,
      cooldownMs: cooldown,
      benchMs: this.config.benchMs,
      retryAfterMs: attempt.retryAfterMs,
    });
    return null;
  }

  private async attemptOnce(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    req: ChatRequest,
    tokens: number,
  ): Promise<Attempt & { body?: unknown; streamBody?: ReadableStream<Uint8Array> }> {
    const keys = keysFor(provider);
    const apiKey = keys[keyIndex];
    const base: Omit<Attempt, "kind" | "status" | "latencyMs"> = {
      provider: provider.id,
      model: model.id,
      keyIndex,
    };

    const adapter = adapterFor(provider.style);
    const call = adapter.buildRequest(provider, model.id, apiKey, req);

    const started = Date.now();
    this.quota.recordRequest(provider, model, keyIndex, tokens, started);

    const controller = new AbortController();
    const timeout =
      this.config.requestTimeoutMs > 0
        ? setTimeout(() => controller.abort(), this.config.requestTimeoutMs)
        : null;

    try {
      const response = await this.fetchImpl(call.url, {
        method: call.method,
        headers: call.headers,
        body: call.body,
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;

      const parsed = parseRateLimitHeaders(response.headers, provider.header_limits);
      this.quota.applyHeaders(provider, model, keyIndex, parsed);

      if (response.ok) {
        if (req.stream) {
          this.quota.logAttempt(provider.id, model.id, keyIndex, response.status, "ok", latencyMs, "stream");
          return {
            ...base,
            status: response.status,
            kind: "ok",
            latencyMs,
            streamBody: response.body ?? new ReadableStream<Uint8Array>(),
          };
        }

        let json: unknown;
        try {
          json = await response.json();
        } catch {
          json = { error: { message: "upstream returned a non-JSON success body" } };
        }
        const body = provider.style === "gemini" ? geminiToOpenAI(provider, model.id, json) : json;

        this.quota.logAttempt(provider.id, model.id, keyIndex, response.status, "ok", latencyMs);
        return { ...base, status: response.status, kind: "ok", latencyMs, body };
      }

      const text = await safeText(response);
      const kind = classifyFailure(response.status, text);

      this.quota.logAttempt(
        provider.id,
        model.id,
        keyIndex,
        response.status,
        kind,
        latencyMs,
        truncate(text),
      );
      return {
        ...base,
        status: response.status,
        kind,
        latencyMs,
        retryAfterMs: parsed.retryAfterMs,
        detail: truncate(text),
      };
    } catch (err) {
      const latencyMs = Date.now() - started;
      const aborted = (err as Error).name === "AbortError";
      const detail = aborted
        ? `timed out after ${this.config.requestTimeoutMs}ms`
        : (err as Error).message;

      this.quota.logAttempt(provider.id, model.id, keyIndex, 0, "network_error", latencyMs, detail);
      return { ...base, status: 0, kind: "network_error", latencyMs, detail };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  /** Keys whose own counters still allow a request, round-robin ordered. */
  private keysWithBudget(
    provider: ProviderEntry,
    model: ModelEntry,
    limits: ModelLimits,
    keyCount: number,
  ): number[] {
    const start = this.keyCursor.get(provider.id) ?? 0;
    const ready: number[] = [];
    for (let step = 0; step < keyCount; step++) {
      const index = (start + step) % keyCount;
      if (this.quota.check(provider, model, limits, index).ok) ready.push(index);
    }
    if (ready.length > 0) {
      this.keyCursor.set(provider.id, (ready[0]! + 1) % keyCount);
    }
    return ready;
  }

  private advanceKey(providerId: string, keyCount: number): number {
    const index = (this.keyCursor.get(providerId) ?? 0) % keyCount;
    this.keyCursor.set(providerId, (index + 1) % keyCount);
    return index;
  }

  private reasonFor(provider: ProviderEntry, model: ModelEntry, limits: ModelLimits): string {
    for (let i = 0; i < keysFor(provider).length; i++) {
      const reason = this.quota.check(provider, model, limits, i).reason;
      if (reason) return reason;
    }
    return "unknown";
  }
}

/**
 * Rank, then interleave by provider: provider A's best model, provider B's
 * best model, ... before anyone's second model. Rank is model priority, then
 * provider priority, then a stable tiebreak so behaviour is reproducible.
 */
function orderCandidates(candidates: Candidate[]): Candidate[] {
  const ranked = [...candidates].sort((a, b) => {
    const ap = a.model.priority ?? a.provider.priority ?? 0;
    const bp = b.model.priority ?? b.provider.priority ?? 0;
    if (bp !== ap) return bp - ap;
    if (a.provider.id !== b.provider.id) return a.provider.id.localeCompare(b.provider.id);
    return a.model.id.localeCompare(b.model.id);
  });

  const buckets = new Map<string, Candidate[]>();
  for (const c of ranked) {
    const list = buckets.get(c.provider.id) ?? [];
    list.push(c);
    buckets.set(c.provider.id, list);
  }

  const ordered: Candidate[] = [];
  for (let depth = 0; ; depth++) {
    let progressed = false;
    for (const list of buckets.values()) {
      const next = list[depth];
      if (next) {
        ordered.push(next);
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  return ordered;
}

export function classifyFailure(status: number, body: string): FailureKind {
  const text = body.toLowerCase();
  if (status === 429) {
    return /daily|per day|per-day|quota|day.*limit|exhaust/.test(text) ? "quota_exhausted" : "rate_limited";
  }
  if (status === 401 || status === 403) return "auth_failed";
  if (
    status === 404 ||
    (status === 400 && /(model|not found|does not exist|unsupported|deprecat)/.test(text))
  ) {
    return "model_unavailable";
  }
  return "provider_error";
}

/**
 * Limits for a pair: the model's own numbers where it has them, otherwise the
 * provider's defaults. Providers like OpenRouter publish one account-wide
 * request cap that every free model shares — that is what `default_limits`
 * plus `scope: account` expresses.
 */
export function effectiveLimits(provider: ProviderEntry, model: ModelEntry): ModelLimits {
  const inherited = provider.default_limits ?? {};
  const out: ModelLimits = {};
  for (const key of ["rpm", "rpd", "tpm", "tpd"] as const) {
    const value = model.limits?.[key] ?? inherited[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function describe(model: string, attempts: Attempt[]): string {
  if (attempts.length === 0) return `no attempt made for "${model}"`;
  const parts = attempts.map(
    (a) => `${a.provider}/${a.model} -> ${a.kind}${a.status ? ` (${a.status})` : ""}`,
  );
  return `every provider in "${model}" failed: ${parts.join("; ")}`;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function truncate(text: string, max = 400): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}
