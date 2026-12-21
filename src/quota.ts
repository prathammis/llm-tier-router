/**
 * Quota book backed by node:sqlite (built into Node 22.5+, no native build).
 *
 * Counters are per API KEY, because that is what the providers enforce: a
 * 429 on key #1 says nothing about key #2. Two kinds of number are stored, and
 * the difference matters:
 *
 *   local_*   - what we counted ourselves, in fixed windows we own.
 *   header_*  - what the provider actually told us on its last response.
 *
 * The router trusts the header when it has one and falls back to the local
 * counter otherwise, because providers reset their windows whenever they like.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ModelEntry, ModelLimits, ProviderEntry } from "./types.ts";

const MS = 1000;
const MINUTE = 60 * MS;
export const DAY = 24 * 60 * MINUTE;

export interface QuotaSnapshot {
  usedMinute: number;
  usedDay: number;
  usedTokensMinute: number;
  usedTokensDay: number;
  remainingRequests: number | null;
  remainingTokens: number | null;
  /** Epoch ms when the provider's daily-request window opens again. */
  resetRequestsAt: number | null;
  /** Epoch ms when the provider's per-minute token window opens again. */
  resetTokensAt: number | null;
  blockedUntil: number;
  consecutiveErrors: number;
  lastStatus: number | null;
  lastSeenAt: number | null;
}

export type BudgetReason =
  | "minute"
  | "day"
  | "tokens_minute"
  | "tokens_day"
  | "cooldown"
  | null;

export interface BudgetCheck {
  ok: boolean;
  reason: BudgetReason;
  retryAfterMs?: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS quota (
  provider            TEXT NOT NULL,
  key_index           INTEGER NOT NULL,
  model               TEXT NOT NULL,
  window_minute       INTEGER NOT NULL,
  window_day          INTEGER NOT NULL,
  local_minute        INTEGER NOT NULL DEFAULT 0,
  local_day           INTEGER NOT NULL DEFAULT 0,
  local_tokens_minute INTEGER NOT NULL DEFAULT 0,
  local_tokens_day    INTEGER NOT NULL DEFAULT 0,
  header_remaining_requests INTEGER,
  header_reset_requests_at  INTEGER,
  header_remaining_tokens   INTEGER,
  header_reset_tokens_at    INTEGER,
  blocked_until       INTEGER NOT NULL DEFAULT 0,
  consecutive_errors  INTEGER NOT NULL DEFAULT 0,
  last_status         INTEGER,
  last_seen_at        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, key_index, model)
);

CREATE TABLE IF NOT EXISTS attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  key_index   INTEGER NOT NULL DEFAULT 0,
  status      INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  latency_ms  INTEGER NOT NULL DEFAULT 0,
  detail      TEXT
);
CREATE INDEX IF NOT EXISTS idx_attempts_ts ON attempts (ts DESC);

CREATE TABLE IF NOT EXISTS key_bench (
  provider       TEXT NOT NULL,
  key_index      INTEGER NOT NULL,
  blocked_until  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, key_index)
);
`;

/**
 * Two orthogonal questions, and getting them apart is the whole point:
 *
 *   modelRow   - do this provider's MODELS share one cap?
 *                `scope: account` collapses them to "*" so five free models
 *                sharing one 50/day cap cannot each spend 50.
 *   storageKey - do this provider's KEYS share one cap?
 *                OpenRouter's 50/day is per account and each key is its own
 *                account, so two keys genuinely double it: keys stay separate.
 *                Google's free quota is applied per *project*, so several keys
 *                in one project spend the same allowance: keys are shared.
 *                The provider decides, via `keys_share_quota`.
 *
 * Auth failures are always tracked per key, because a revoked key is a key
 * problem and must not bench the keys that still work.
 */
function modelRow(model: ModelEntry): string {
  return (model.scope ?? "model") === "account" ? "*" : model.id;
}

function storageKey(provider: ProviderEntry, keyIndex: number): number {
  return provider.keys_share_quota ? 0 : keyIndex;
}

export class QuotaBook {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      const dir = dirname(path);
      if (dir && dir !== "." && dir !== "") mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 2000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private row(providerId: string, keyIndex: number, modelId: string) {
    return this.db
      .prepare("SELECT * FROM quota WHERE provider = ? AND key_index = ? AND model = ?")
      .get(providerId, keyIndex, modelId) as Record<string, unknown> | undefined;
  }

  /** Read the counters for one (provider, key, model), rolling windows first. */
  snapshot(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    now = Date.now(),
  ): QuotaSnapshot {
    const modelId = modelRow(model);
    const storedKey = storageKey(provider, keyIndex);
    const minuteWindow = Math.floor(now / MINUTE);
    const dayWindow = Math.floor(now / DAY);
    const r = this.row(provider.id, storedKey, modelId);

    if (!r || Number(r.window_day) !== dayWindow) {
      // The daily window rolled over, or this is the first sight of the triple.
      // Per-minute counters reset with it, and so does any stale cooldown.
      if (r) {
        this.db
          .prepare(
            `UPDATE quota
               SET window_minute = ?, window_day = ?,
                   local_minute = 0, local_day = 0,
                   local_tokens_minute = 0, local_tokens_day = 0,
                   header_remaining_requests = NULL, header_remaining_tokens = NULL,
                   header_reset_requests_at = NULL, header_reset_tokens_at = NULL,
                   blocked_until = 0, consecutive_errors = 0
             WHERE provider = ? AND key_index = ? AND model = ?`,
          )
          .run(minuteWindow, dayWindow, provider.id, storedKey, modelId);
      } else {
        this.db
          .prepare(
            `INSERT INTO quota
               (provider, key_index, model, window_minute, window_day,
                blocked_until, consecutive_errors)
             VALUES (?, ?, ?, ?, ?, 0, 0)`,
          )
          .run(provider.id, storedKey, modelId, minuteWindow, dayWindow);
      }
    } else if (Number(r.window_minute) !== minuteWindow) {
      // Only the minute rolled over: keep the daily counters, drop the minute's.
      this.db
        .prepare(
          `UPDATE quota
             SET window_minute = ?, local_minute = 0, local_tokens_minute = 0
           WHERE provider = ? AND key_index = ? AND model = ?`,
        )
        .run(minuteWindow, provider.id, storedKey, modelId);
    }

    const fresh = this.row(provider.id, storedKey, modelId)!;
    return {
      usedMinute: Number(fresh.local_minute),
      usedDay: Number(fresh.local_day),
      usedTokensMinute: Number(fresh.local_tokens_minute),
      usedTokensDay: Number(fresh.local_tokens_day),
      remainingRequests: nullableNumber(fresh.header_remaining_requests),
      remainingTokens: nullableNumber(fresh.header_remaining_tokens),
      resetRequestsAt: nullableNumber(fresh.header_reset_requests_at),
      resetTokensAt: nullableNumber(fresh.header_reset_tokens_at),
      blockedUntil: Number(fresh.blocked_until),
      consecutiveErrors: Number(fresh.consecutive_errors),
      lastStatus: nullableNumber(fresh.last_status),
      lastSeenAt: Number(fresh.last_seen_at) || null,
    };
  }

  /** Would sending now break a published limit for this key? */
  check(
    provider: ProviderEntry,
    model: ModelEntry,
    limits: ModelLimits,
    keyIndex: number,
    now = Date.now(),
  ): BudgetCheck {
    // A key benched for bad credentials is skipped regardless of how much quota
    // is left, and independently of the other keys.
    const bench = this.keyBlockedUntil(provider.id, keyIndex);
    if (bench > now) {
      return { ok: false, reason: "cooldown", retryAfterMs: bench - now };
    }

    const snap = this.snapshot(provider, model, keyIndex, now);

    if (snap.blockedUntil > now) {
      return { ok: false, reason: "cooldown", retryAfterMs: snap.blockedUntil - now };
    }
    if (limits.rpm !== undefined && snap.usedMinute >= limits.rpm) {
      return { ok: false, reason: "minute", retryAfterMs: MINUTE - (now % MINUTE) };
    }
    if (limits.rpd !== undefined && snap.usedDay >= limits.rpd) {
      return { ok: false, reason: "day", retryAfterMs: DAY - (now % DAY) };
    }
    if (limits.tpm !== undefined && snap.usedTokensMinute >= limits.tpm) {
      return { ok: false, reason: "tokens_minute", retryAfterMs: MINUTE - (now % MINUTE) };
    }
    if (limits.tpd !== undefined && snap.usedTokensDay >= limits.tpd) {
      return { ok: false, reason: "tokens_day", retryAfterMs: DAY - (now % DAY) };
    }

    // Trust the provider's own header when it says the well is dry.
    if (snap.remainingRequests !== null && snap.remainingRequests <= 0) {
      return {
        ok: false,
        reason: "day",
        retryAfterMs: snap.resetRequestsAt ? snap.resetRequestsAt - now : DAY,
      };
    }
    if (snap.remainingTokens !== null && snap.remainingTokens <= 0) {
      return {
        ok: false,
        reason: "tokens_minute",
        retryAfterMs: snap.resetTokensAt ? snap.resetTokensAt - now : MINUTE,
      };
    }

    return { ok: true, reason: null };
  }

  /** Charge one outbound attempt to this key's counters. */
  recordRequest(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    estimatedTokens: number,
    now = Date.now(),
  ): void {
    const modelId = modelRow(model);
    const storedKey = storageKey(provider, keyIndex);
    this.snapshot(provider, model, keyIndex, now);
    this.db
      .prepare(
        `UPDATE quota
           SET local_minute = local_minute + 1,
               local_day = local_day + 1,
               local_tokens_minute = local_tokens_minute + ?,
               local_tokens_day = local_tokens_day + ?,
               last_seen_at = ?
         WHERE provider = ? AND key_index = ? AND model = ?`,
      )
      .run(estimatedTokens, estimatedTokens, now, provider.id, storedKey, modelId);
  }

  /** Fold a provider's rate-limit headers into the book for this key. */
  applyHeaders(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    parsed: {
      remainingRequests?: number;
      remainingTokens?: number;
      resetRequestsAt?: number;
      resetTokensAt?: number;
    },
  ): void {
    if (parsed.remainingRequests === undefined && parsed.remainingTokens === undefined) return;
    const modelId = modelRow(model);
    const storedKey = storageKey(provider, keyIndex);
    // Ensure the row exists before updating it: a provider can hand us headers
    // the very first time we ever see this (provider, key, model), and an UPDATE
    // against a missing row is a silent no-op.
    this.snapshot(provider, model, keyIndex);
    this.db
      .prepare(
        `UPDATE quota
           SET header_remaining_requests = COALESCE(?, header_remaining_requests),
               header_remaining_tokens   = COALESCE(?, header_remaining_tokens),
               header_reset_requests_at  = COALESCE(?, header_reset_requests_at),
               header_reset_tokens_at    = COALESCE(?, header_reset_tokens_at)
         WHERE provider = ? AND key_index = ? AND model = ?`,
      )
      .run(
        parsed.remainingRequests ?? null,
        parsed.remainingTokens ?? null,
        parsed.resetRequestsAt ?? null,
        parsed.resetTokensAt ?? null,
        provider.id,
        storedKey,
        modelId,
      );
  }

  recordSuccess(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    status: number,
    now = Date.now(),
  ): void {
    const modelId = modelRow(model);
    const storedKey = storageKey(provider, keyIndex);
    this.snapshot(provider, model, keyIndex, now);
    this.db
      .prepare(
        `UPDATE quota
           SET consecutive_errors = 0, blocked_until = 0, last_status = ?, last_seen_at = ?
         WHERE provider = ? AND key_index = ? AND model = ?`,
      )
      .run(status, now, provider.id, storedKey, modelId);
  }

  /**
   * Record a failed attempt.
   *
   * Which counter gets written matters, and the two kinds differ:
   *
   *   429 / quota    - the provider is throttling. Block for exactly as long as
   *                    Retry-After asked. If the provider's quota is shared
   *                    across keys (Google, per project) the shared row is
   *                    blocked, because every key would hit the same wall.
   *   5xx, timeout   - escalate to benching after three in a row, so a dead free
   *                    tier stops eating attempts all day.
   *   401 / 403      - a *key* problem, never a quota problem. Bench that key
   *                    alone in key_bench. Writing it to a shared row would bench
   *                    working keys because one credential died.
   */
  recordFailure(
    provider: ProviderEntry,
    model: ModelEntry,
    keyIndex: number,
    opts: {
      status: number;
      kind: string;
      cooldownMs: number;
      benchMs: number;
      retryAfterMs?: number;
    },
    now = Date.now(),
  ): void {
    const modelId = modelRow(model);
    const storedKey = storageKey(provider, keyIndex);

    if (opts.kind === "auth_failed") {
      this.benchKey(provider.id, keyIndex, now + opts.benchMs);
      this.snapshot(provider, model, keyIndex, now);
      this.db
        .prepare(
          `UPDATE quota
             SET consecutive_errors = consecutive_errors + 1, last_status = ?, last_seen_at = ?
           WHERE provider = ? AND key_index = ? AND model = ?`,
        )
        .run(opts.status, now, provider.id, storedKey, modelId);
      return;
    }

    const snap = this.snapshot(provider, model, keyIndex, now);
    const nextErrors = snap.consecutiveErrors + 1;

    let block: number;
    if (opts.kind === "rate_limited" || opts.kind === "quota_exhausted") {
      block = opts.retryAfterMs ?? opts.cooldownMs;
    } else if (nextErrors >= 3) {
      block = Math.max(opts.cooldownMs, opts.benchMs);
    } else {
      block = opts.cooldownMs;
    }

    this.db
      .prepare(
        `UPDATE quota
           SET consecutive_errors = ?, blocked_until = ?, last_status = ?, last_seen_at = ?
         WHERE provider = ? AND key_index = ? AND model = ?`,
      )
      .run(nextErrors, now + block, opts.status, now, provider.id, storedKey, modelId);
  }

  /** Epoch ms until which this specific key is benched for bad credentials. */
  keyBlockedUntil(providerId: string, keyIndex: number): number {
    const r = this.db
      .prepare("SELECT blocked_until FROM key_bench WHERE provider = ? AND key_index = ?")
      .get(providerId, keyIndex) as { blocked_until?: number } | undefined;
    return r ? Number(r.blocked_until) : 0;
  }

  benchKey(providerId: string, keyIndex: number, until: number): void {
    this.db
      .prepare(
        `INSERT INTO key_bench (provider, key_index, blocked_until)
         VALUES (?, ?, ?)
         ON CONFLICT (provider, key_index)
         DO UPDATE SET blocked_until = MAX(blocked_until, excluded.blocked_until)`,
      )
      .run(providerId, keyIndex, until);
  }

  logAttempt(
    provider: string,
    model: string,
    keyIndex: number,
    status: number,
    kind: string,
    latencyMs: number,
    detail?: string,
    now = Date.now(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO attempts (ts, provider, model, key_index, status, kind, latency_ms, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(now, provider, model, keyIndex, status, kind, Math.round(latencyMs), detail ?? null);
  }

  recentAttempts(limit = 50) {
    return this.db
      .prepare(
        `SELECT ts, provider, model, key_index, status, kind, latency_ms, detail
           FROM attempts ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];
  }

  /** Wipe everything: used by tests and by the demo. */
  reset(): void {
    this.db.exec("DELETE FROM quota; DELETE FROM attempts;");
  }
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** Rough token estimate: no tokenizer here, and the published limits are coarse. */
export function estimateTokens(body: unknown): number {
  if (typeof body !== "object" || body === null) return 0;
  const b = body as Record<string, unknown>;
  let chars = 0;
  if (Array.isArray(b.messages)) {
    for (const m of b.messages) {
      if (typeof m !== "object" || m === null) continue;
      const content = (m as Record<string, unknown>).content;
      if (typeof content === "string") chars += content.length;
      else if (Array.isArray(content)) chars += JSON.stringify(content).length;
    }
  }
  if (typeof b.model === "string") chars += b.model.length;
  const maxTokens = typeof b.max_tokens === "number" ? b.max_tokens : 512;
  return Math.max(1, Math.round(chars / 4) + maxTokens);
}
