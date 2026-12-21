#!/usr/bin/env node
/**
 * HTTP surface. Plain node:http on purpose: one proxy route, one status page,
 * no framework between a client and a free tier.
 *
 *   POST /v1/chat/completions   the product
 *   GET  /v1/models             every provider/model plus every group alias
 *   GET  /                      status page
 *   GET  /status                status as JSON
 *   GET  /attempts              the failover log, which is the demo
 *   GET  /health                liveness
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { loadEnvFile, intFromEnv } from "./env.ts";
import { Registry, LimitsError } from "./limits.ts";
import { QuotaBook } from "./quota.ts";
import { Router, NoRouteError, defaultRouterConfig, type FetchLike, type RouterConfig } from "./router.ts";
import { buildStatus, listModels } from "./status.ts";
import { renderStatusPage } from "./status-page.ts";
import type { ChatMessage } from "./types.ts";

loadEnvFile();

const LIMITS_PATH = resolve(process.cwd(), process.env.LIMITS_PATH ?? "limits.yaml");
const DB_PATH = resolve(process.cwd(), process.env.DB_PATH ?? "data/quotas.sqlite");
const PORT = intFromEnv("PORT", 8787);
const CLIENT_KEY = process.env.OPENLLMROUTER_KEY ?? "";

const routerConfig: RouterConfig = {
  ...defaultRouterConfig,
  maxAttempts: intFromEnv("MAX_ATTEMPTS", defaultRouterConfig.maxAttempts),
  cooldownMs: intFromEnv("COOLDOWN_SECONDS", 30) * 1000,
  benchMs: intFromEnv("BENCH_SECONDS", 3600) * 1000,
  requestTimeoutMs: intFromEnv("REQUEST_TIMEOUT_SECONDS", 30) * 1000,
  allowUnverified: process.env.ALLOW_UNVERIFIED_PROVIDERS === "true",
};

export interface App {
  registry: Registry;
  quota: QuotaBook;
  router: Router;
  handler: (req: IncomingMessage, res: ServerResponse) => void;
}

/**
 * The bind rule, separated from boot so it can be tested and so a container
 * can reason about it too.
 *
 * Loopback with no key is fine: your machine, your quota. Anything broader
 * needs a key, because an open router is a wallet other people spend through —
 * and free tiers ban the account holder, not the stranger.
 */
export function resolveBind(
  host: string,
  clientKey: string,
): { ok: true; exposed: boolean } | { ok: false; exposed: true; reason: string } {
  const exposed = host !== "127.0.0.1" && host !== "localhost" && host !== "::1";
  // A line like OPENLLMROUTER_KEY=" " must not read as protected.
  if (exposed && clientKey.trim() === "") {
    return {
      ok: false,
      exposed,
      reason: `refusing to bind ${host} without a client key`,
    };
  }
  return { ok: true, exposed };
}

export interface AppOptions {
  limitsPath?: string;
  dbPath?: string;
  clientKey?: string;
  config?: Partial<RouterConfig>;
  fetchImpl?: FetchLike;
}

export function createApp(options: AppOptions = {}): App {
  const limitsPath = options.limitsPath ?? LIMITS_PATH;
  const dbPath = options.dbPath ?? DB_PATH;
  const clientKey = options.clientKey ?? CLIENT_KEY;
  const cfg = { ...routerConfig, ...options.config };
  const fetchImpl = options.fetchImpl ?? fetch;

  const registry = Registry.load(limitsPath);
  const quota = new QuotaBook(dbPath);
  const router = new Router(registry, quota, cfg, fetchImpl);

  async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;

    try {
      if (path === "/health") {
        json(res, 200, {
          ok: true,
          providers: registry.providers().length,
          groups: registry.groups().length,
        });
        return;
      }

      if (path === "/" || path === "/status.html") {
        const payload = buildStatus(registry, quota);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderStatusPage(payload));
        return;
      }

      if (path === "/status") {
        json(res, 200, buildStatus(registry, quota));
        return;
      }

      if (path === "/attempts") {
        json(res, 200, {
          object: "list",
          data: quota.recentAttempts(intFromEnv(url.searchParams.get("limit") ?? "50", 50)),
        });
        return;
      }

      if (path === "/v1/models") {
        if (!authorized(req, clientKey)) return unauthorized(res);
        json(res, 200, listModels(registry));
        return;
      }

      if (path === "/admin/reset" && req.method === "POST") {
        if (!authorized(req, clientKey)) return unauthorized(res);
        quota.reset();
        json(res, 200, { ok: true, reset: true });
        return;
      }

      if (path === "/v1/chat/completions") {
        if (req.method !== "POST") {
          openaiError(res, 405, "method_not_allowed", "POST /v1/chat/completions");
          return;
        }
        if (!authorized(req, clientKey)) return unauthorized(res);
        await handleCompletion(req, res, url);
        return;
      }

      openaiError(res, 404, "not_found", `no route at ${path}`);
    } catch (err) {
      if (err instanceof LimitsError) {
        openaiError(res, 500, "limits_error", err.message);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      openaiError(res, 500, "internal_error", message);
    }
  }

  async function handleCompletion(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      openaiError(res, 400, "invalid_json", "request body must be JSON");
      return;
    }

    let chatReq;
    try {
      chatReq = parseChatRequest(parsed);
    } catch (err) {
      openaiError(res, 400, "invalid_request", (err as Error).message);
      return;
    }

    const forceProvider =
      req.headers["x-openllmrouter-provider"] ?? url.searchParams.get("provider") ?? undefined;

    try {
      const result = await router.complete(chatReq, {
        forceProvider: typeof forceProvider === "string" ? forceProvider : undefined,
      });

      const headers = {
        "content-type": result.streamBody ? "text/event-stream" : "application/json",
        "x-openllmrouter-provider": result.target.provider.id,
        "x-openllmrouter-model": result.target.model.id,
        "x-openllmrouter-attempts": String(result.attempts.length),
        "cache-control": "no-store",
      };

      if (result.streamBody) {
        res.writeHead(200, headers);
        const nodeStream = Readable.fromWeb(result.streamBody as never);
        nodeStream.pipe(res);
        nodeStream.on("error", () => res.destroy());
        req.on("close", () => nodeStream.destroy());
        return;
      }

      res.writeHead(200, headers);
      res.end(JSON.stringify(result.body));
    } catch (err) {
      if (err instanceof NoRouteError) {
        const status = exhaustStatus(err.attempts);
        res.writeHead(status, {
          "content-type": "application/json",
          "x-openllmrouter-attempts": String(err.attempts.length),
          ...(status === 429 ? { "retry-after": String(Math.ceil(maxRetryAfter(err.attempts) / 1000)) } : {}),
        });
        res.end(
          JSON.stringify({
            error: {
              message: err.message,
              type: status === 429 ? "rate_limit_exceeded" : "upstream_unavailable",
              code: status === 429 ? "all_providers_exhausted" : "no_working_provider",
              attempts: err.attempts,
            },
          }),
        );
        return;
      }
      throw err;
    }
  }

  return { registry, quota, router, handler };
}

/* ------------------------------- helpers ------------------------------- */

function parseChatRequest(input: unknown) {
  if (typeof input !== "object" || input === null) {
    throw new Error("request body must be a JSON object");
  }
  const body = input as Record<string, unknown>;
  if (typeof body.model !== "string" || body.model.trim() === "") {
    throw new Error("`model` is required");
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error("`messages` must be a non-empty array");
  }
  for (const m of body.messages) {
    if (typeof m !== "object" || m === null) throw new Error("each message must be an object");
    const msg = m as Record<string, unknown>;
    if (typeof msg.role !== "string") throw new Error("each message needs a string `role`");
  }

  const known = new Set([
    "model",
    "messages",
    "stream",
    "temperature",
    "max_tokens",
    "max_completion_tokens",
    "top_p",
    "stop",
  ]);
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (!known.has(k)) extra[k] = v;
  }

  const maxTokens =
    typeof body.max_tokens === "number"
      ? body.max_tokens
      : typeof body.max_completion_tokens === "number"
        ? body.max_completion_tokens
        : undefined;

  return {
    model: body.model.trim(),
    messages: body.messages as ChatMessage[],
    stream: body.stream === true,
    ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(typeof body.top_p === "number" ? { top_p: body.top_p } : {}),
    ...(typeof body.stop === "string" || Array.isArray(body.stop) ? { stop: body.stop } : {}),
    extra,
  };
}

function authorized(req: IncomingMessage, clientKey: string): boolean {
  if (clientKey === "") return true;
  const header = req.headers.authorization ?? "";
  return header === `Bearer ${clientKey}` || header === clientKey;
}

function unauthorized(res: ServerResponse) {
  return openaiError(res, 401, "unauthorized", "missing or invalid API key");
}

/**
 * Pick the status to return when every provider failed. 429 only when the
 * whole chain was rate-limited or benched; otherwise it is an upstream problem,
 * and lying about that would send clients into the wrong retry loop.
 */
/**
 * Pick the status to return when every provider failed. 429 only when the whole
 * chain was rate limited; otherwise it is an upstream problem, and lying about
 * that would send clients into the wrong retry loop. Exported so the demo can
 * show the decision instead of asserting it.
 */
export function exhaustStatus(attempts: { kind: string }[]): number {
  const real = attempts.filter((a) => a.kind !== "model_unavailable");
  const rateLimited = real.filter(
    (a) => a.kind === "rate_limited" || a.kind === "quota_exhausted" || a.kind === "local_budget",
  );
  if (real.length > 0 && rateLimited.length === real.length) return 429;
  if (rateLimited.length > 0) return 503;
  return 503;
}

function maxRetryAfter(attempts: { retryAfterMs?: number }[]): number {
  return Math.max(...attempts.map((a) => a.retryAfterMs ?? 1000), 1000);
}

function json(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function openaiError(res: ServerResponse, status: number, code: string, message: string) {
  json(res, status, {
    error: { message, type: code, code, param: null },
  });
}

function readBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        rejectBody(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

/* -------------------------------- boot --------------------------------- */

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  let app: App;
  try {
    app = createApp();
  } catch (err) {
    console.error(`failed to start: ${(err as Error).message}`);
    process.exit(1);
  }

  const server = createServer(app.handler);

  const host = process.env.OPENLLMROUTER_HOST ?? "127.0.0.1";
  const bind = resolveBind(host, CLIENT_KEY);

  if (!bind.ok) {
    console.error(
      [
        `${bind.reason}.`,
        ``,
        `An open router is an open wallet: every request spends YOUR free quota,`,
        `and free tiers ban accounts, not strangers. Set one in .env:`,
        ``,
        `    OPENLLMROUTER_KEY=*** tsx scripts/make-key.ts)`,
        ``,
        `or stay local (the default) with OPENLLMROUTER_HOST=127.0.0.1.`,
      ].join("\n"),
    );
    process.exit(1);
  }

  server.listen(PORT, host, () => {
    const status = buildStatus(app.registry, app.quota);
    const ready = status.providers.filter((p) => p.keys_configured > 0);
    const skipped = status.providers.filter((p) => p.keys_configured === 0);

    console.log(`LLM Tier Router listening on http://${host}:${PORT}`);
    console.log(`limits: ${LIMITS_PATH} (updated ${status.limits_updated ?? "unset"})`);
    console.log(`db:     ${DB_PATH}`);
    console.log(`groups: ${status.groups.map((g) => g.name).join(", ")}`);
    console.log(
      ready.length > 0
        ? `ready:  ${ready.map((p) => `${p.id} (${p.keys_configured} key)`).join(", ")}`
        : "no provider keys configured — GET / lists what to set",
    );
    if (skipped.length > 0) console.log(`skipped: ${skipped.map((p) => p.id).join(", ")}`);

    if (CLIENT_KEY === "") {
      console.log(
        `open to anything on ${host} (no client key). Fine on your own machine;`,
      );
      console.log(`set OPENLLMROUTER_KEY before forwarding this port to anyone else.`);
    } else if (bind.exposed) {
      console.log(`protected by a client key; clients need: Authorization: Bearer <OPENLLMROUTER_KEY>`);
    }
  });

  const shutdown = () => {
    server.close();
    app.quota.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
