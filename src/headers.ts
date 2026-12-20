/**
 * Rate-limit header parsing.
 *
 * Two dialects show up in the wild:
 *   Groq / Google: x-ratelimit-remaining-requests (daily), -remaining-tokens
 *                  (per minute), plus reset durations like "849s" or "1d1h".
 *   OpenRouter:    x-ratelimit-limit / -remaining / -reset (flat).
 * Retry-After is honoured by both.
 */
import type { HeaderLimits } from "./types.ts";

const MS = 1000;
const MIN = 60 * MS;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export interface ParsedLimits {
  remainingRequests?: number;
  remainingTokens?: number;
  limitRequests?: number;
  /** Epoch ms when the daily-request window opens again. */
  resetRequestsAt?: number;
  /** Epoch ms when the per-minute token window opens again. */
  resetTokensAt?: number;
  retryAfterMs?: number;
  raw: Record<string, string>;
}

/** "849s", "1d1h30m", "2026-12-21T00:00:00Z", "30" -> ms duration / absolute time. */
export function parseDuration(input: string): number | null {
  const value = input.trim();
  if (!value) return null;

  if (/^\d+(\.\d+)?$/.test(value)) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * MS) : null;
  }

  const iso = Date.parse(value);
  if (!Number.isNaN(iso)) {
    const ms = iso - Date.now();
    return ms > 0 ? ms : 0;
  }

  // Google/Groq style compound durations: 1d2h30m45s
  const parts = value.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/g);
  let total = 0;
  let matched = false;
  for (const [, amount, unit] of parts) {
    matched = true;
    const n = Number(amount);
    if (!Number.isFinite(n)) continue;
    total +=
      unit === "d" ? n * DAY : unit === "h" ? n * HOUR : unit === "m" ? n * MIN : n * MS;
  }
  return matched && total > 0 ? Math.round(total) : null;
}

function num(headers: Map<string, string>, name: string | undefined): number | undefined {
  if (!name) return undefined;
  const raw = headers.get(name.toLowerCase());
  if (raw === undefined) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

export function parseRateLimitHeaders(
  headers: Headers,
  mapping: HeaderLimits | undefined,
): ParsedLimits {
  const raw: Record<string, string> = {};
  const lookup = new Map<string, string>();
  headers.forEach((value, key) => {
    raw[key] = value;
    lookup.set(key.toLowerCase(), value);
  });

  const out: ParsedLimits = { raw };

  // Dialect 1 (Groq, Google): -remaining-requests is the daily window,
  // -remaining-tokens is the per-minute window.
  out.remainingRequests = num(lookup, mapping?.requests);
  out.remainingTokens = num(lookup, mapping?.tokens);

  // Dialect 2 (OpenRouter): flat limit / remaining pair, request-count only.
  // Only used when dialect 1 produced nothing, so the two never fight.
  out.limitRequests = num(lookup, mapping?.limit);
  if (out.remainingRequests === undefined) {
    out.remainingRequests = num(lookup, mapping?.remaining);
  }

  const retryRaw = lookup.get("retry-after");
  if (retryRaw !== undefined) {
    const secs = Number(retryRaw.trim());
    out.retryAfterMs = Number.isFinite(secs) ? Math.round(secs * MS) : parseDuration(retryRaw) ?? undefined;
  }

  // Reset windows. Dialect 1 sends one header per window; dialect 2 sends a
  // single reset for the request window.
  out.resetRequestsAt = absoluteFrom(
    lookup.get("x-ratelimit-reset-requests") ?? lookup.get(mapping?.reset?.toLowerCase() ?? "") ?? lookup.get("x-ratelimit-reset"),
  );
  out.resetTokensAt = absoluteFrom(lookup.get("x-ratelimit-reset-tokens"));
  return out;
}

/** Header value -> epoch ms. Accepts "849s", "1d1h", "30", ISO timestamps. */
function absoluteFrom(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const d = parseDuration(raw);
  return d === null ? undefined : Date.now() + d;
}
