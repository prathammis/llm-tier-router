import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DAY, estimateTokens, QuotaBook } from "../src/quota.ts";
import { effectiveLimits } from "../src/router.ts";
import { Registry } from "../src/limits.ts";
import { LIMITS_PATH } from "./helpers.ts";

const registry = Registry.load(LIMITS_PATH);
const groq = registry.provider("groq")!;
const groqModel = groq.models.find((m) => m.id === "gpt-oss-20b")!;
const google = registry.provider("google")!;
const geminiFlash = google.models.find((m) => m.id === "gemini-2.5-flash")!;

let q: QuotaBook;
beforeEach(() => {
  q = new QuotaBook(":memory:");
});
afterEach(() => q.close());

describe("QuotaBook counters", () => {
  it("starts empty", () => {
    const snap = q.snapshot(groq, groqModel, 0);
    expect(snap.usedMinute).toBe(0);
    expect(snap.usedDay).toBe(0);
    expect(snap.remainingRequests).toBeNull();
  });

  it("counts requests in both the minute and the day window", () => {
    const now = Date.now();
    q.recordRequest(groq, groqModel, 0, 100, now);
    q.recordRequest(groq, groqModel, 0, 100, now);
    const snap = q.snapshot(groq, groqModel, 0, now);
    expect(snap.usedMinute).toBe(2);
    expect(snap.usedDay).toBe(2);
  });

  it("blocks a key once it hits its per-minute limit", () => {
    const limits = effectiveLimits(groq, groqModel);
    expect(limits.rpm).toBe(8);

    const now = Date.now();
    for (let i = 0; i < 8; i++) q.recordRequest(groq, groqModel, 0, 10, now);

    const check = q.check(groq, groqModel, limits, 0, now);
    expect(check.ok).toBe(false);
    expect(check.reason).toBe("minute");
    expect(check.retryAfterMs).toBeGreaterThan(0);
    expect(check.retryAfterMs!).toBeLessThanOrEqual(60_000);
  });

  it("keeps serving from a second key when the first is spent", () => {
    // This is the whole reason counters are per key: a 429 on key #0 says
    // nothing about key #1.
    const limits = effectiveLimits(groq, groqModel);
    const now = Date.now();
    for (let i = 0; i < 8; i++) q.recordRequest(groq, groqModel, 0, 10, now);

    expect(q.check(groq, groqModel, limits, 0, now).ok).toBe(false);
    expect(q.check(groq, groqModel, limits, 1, now).ok).toBe(true);
  });

  it("shares one counter across models marked scope: account", () => {
    const a = groq.models.find((m) => m.id === "gpt-oss-20b")!;
    const b = groq.models.find((m) => m.id === "gpt-oss-120b")!;
    expect(a.scope).toBe("account");
    expect(b.scope).toBe("account");

    const now = Date.now();
    q.recordRequest(groq, a, 0, 10, now);
    // The second model of the same provider sees the first model's spend.
    expect(q.snapshot(groq, b, 0, now).usedMinute).toBe(1);
  });

  it("keeps separate counters for models marked scope: model", () => {
    const flash = google.models.find((m) => m.id === "gemini-2.5-flash")!;
    const lite = google.models.find((m) => m.id === "gemini-2.5-flash-lite")!;
    expect(flash.scope).toBe("model");

    const now = Date.now();
    q.recordRequest(google, flash, 0, 10, now);
    expect(q.snapshot(google, lite, 0, now).usedMinute).toBe(0);
  });

  it("resets the minute window but keeps the day window", () => {
    const t0 = 1_700_000_000_000;
    q.recordRequest(groq, groqModel, 0, 10, t0);
    q.recordRequest(groq, groqModel, 0, 10, t0);

    const later = t0 + 61_000;
    const snap = q.snapshot(groq, groqModel, 0, later);
    expect(snap.usedMinute).toBe(0);
    expect(snap.usedDay).toBe(2);
  });

  it("resets everything when the day window rolls over", () => {
    const t0 = 1_700_000_000_000;
    q.recordRequest(groq, groqModel, 0, 10, t0);
    q.recordFailure(groq, groqModel, 0, { status: 429, kind: "rate_limited", cooldownMs: 60_000, benchMs: 60_000 }, t0);
    expect(q.snapshot(groq, groqModel, 0, t0).blockedUntil).toBe(t0 + 60_000);

    const nextDay = t0 + DAY + 1;
    const snap = q.snapshot(groq, groqModel, 0, nextDay);
    expect(snap.usedDay).toBe(0);
    expect(snap.blockedUntil).toBe(0);
    expect(snap.consecutiveErrors).toBe(0);
    expect(q.check(groq, groqModel, effectiveLimits(groq, groqModel), 0, nextDay).ok).toBe(true);
  });
});

describe("rate-limit headers override our own counting", () => {
  it("blocks on a header that says the daily quota is gone", () => {
    const limits = effectiveLimits(groq, groqModel);
    const now = Date.now();
    q.applyHeaders(groq, groqModel, 0, {
      remainingRequests: 0,
      remainingTokens: 5000,
      resetRequestsAt: now + 3_600_000,
    });

    const check = q.check(groq, groqModel, limits, 0, now);
    expect(check.ok).toBe(false);
    expect(check.reason).toBe("day");
    expect(check.retryAfterMs).toBeGreaterThan(3_000_000);
  });

  it("trusts the provider's remaining count over our lower local count", () => {
    const now = Date.now();
    q.recordRequest(groq, groqModel, 0, 10, now);
    q.applyHeaders(groq, geminiFlash, 0, { remainingRequests: 3, remainingTokens: 100_000 });
    const snap = q.snapshot(groq, geminiFlash, 0, now);
    expect(snap.remainingRequests).toBe(3);
  });

  it("splits the two reset windows", () => {
    const now = Date.now();
    q.applyHeaders(groq, groqModel, 0, {
      remainingRequests: 100,
      remainingTokens: 4000,
      resetRequestsAt: now + 86_400_000,
      resetTokensAt: now + 40_000,
    });
    const snap = q.snapshot(groq, groqModel, 0, now);
    expect(snap.resetRequestsAt).toBe(now + 86_400_000);
    expect(snap.resetTokensAt).toBe(now + 40_000);
  });

  it("ignores a response that carried no headers", () => {
    q.applyHeaders(groq, groqModel, 0, {});
    expect(q.snapshot(groq, groqModel, 0).remainingRequests).toBeNull();
  });
});

describe("cooldowns and benching", () => {
  it("cools a key down for exactly Retry-After on a 429", () => {
    const now = Date.now();
    const limits = effectiveLimits(groq, groqModel);
    q.recordFailure(groq, groqModel, 0, {
      status: 429,
      kind: "rate_limited",
      cooldownMs: 30_000,
      benchMs: 3_600_000,
      retryAfterMs: 12_000,
    }, now);

    // blocked_until is a stored timestamp, so it survives being read; what
    // matters is when check() stops refusing.
    expect(q.snapshot(groq, groqModel, 0, now).blockedUntil).toBe(now + 12_000);
    expect(q.check(groq, groqModel, limits, 0, now + 11_000).reason).toBe("cooldown");
    // Free again once the window the provider named has passed.
    expect(q.check(groq, groqModel, limits, 0, now + 13_000).ok).toBe(true);
  });

  it("benches a pair after three hard failures", () => {
    const now = Date.now();
    const limits = effectiveLimits(groq, groqModel);
    for (let i = 0; i < 3; i++) {
      q.recordFailure(groq, groqModel, 0, { status: 500, kind: "provider_error", cooldownMs: 1000, benchMs: 60_000 }, now);
    }
    const snap = q.snapshot(groq, groqModel, 0, now);
    expect(snap.consecutiveErrors).toBe(3);
    expect(snap.blockedUntil).toBe(now + 60_000);
    expect(q.check(groq, groqModel, limits, 0, now).reason).toBe("cooldown");
  });

  it("clears the error streak on a success", () => {
    const now = Date.now();
    q.recordFailure(groq, groqModel, 0, { status: 500, kind: "provider_error", cooldownMs: 1000, benchMs: 60_000 }, now);
    q.recordSuccess(groq, groqModel, 0, 200, now);
    const snap = q.snapshot(groq, groqModel, 0, now);
    expect(snap.consecutiveErrors).toBe(0);
    expect(snap.blockedUntil).toBe(0);
    expect(snap.lastStatus).toBe(200);
  });
});

describe("attempt log", () => {
  it("records attempts newest first", () => {
    q.logAttempt("groq", "gpt-oss-20b", 0, 429, "rate_limited", 120, "first");
    q.logAttempt("google", "gemini-2.5-flash", 0, 200, "ok", 300);

    const rows = q.recentAttempts(10);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.provider).toBe("google");
    expect(rows[1]!.kind).toBe("rate_limited");
    expect(rows[1]!.detail).toBe("first");
  });

  it("honours the limit", () => {
    for (let i = 0; i < 5; i++) q.logAttempt("groq", "m", 0, 200, "ok", 1);
    expect(q.recentAttempts(2)).toHaveLength(2);
  });

  it("wipes on reset", () => {
    q.recordRequest(groq, groqModel, 0, 10);
    q.logAttempt("groq", "m", 0, 200, "ok", 1);
    q.reset();
    expect(q.recentAttempts(10)).toHaveLength(0);
    expect(q.snapshot(groq, groqModel, 0).usedDay).toBe(0);
  });
});

describe("estimateTokens", () => {
  it("grows with prompt length and reserves the requested output", () => {
    const short = estimateTokens({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 50,
    });
    const long = estimateTokens({
      model: "m",
      messages: [{ role: "user", content: "a".repeat(4000) }],
      max_tokens: 50,
    });
    expect(long).toBeGreaterThan(short * 10);
    // Roughly chars/4 plus the reserved output; good enough against coarse caps.
    expect(short).toBeGreaterThanOrEqual(50);
    expect(long).toBeLessThan((4000 / 4) * 2 + 50);
  });

  it("never returns zero for a real request", () => {
    expect(estimateTokens({ messages: [] })).toBeGreaterThanOrEqual(1);
  });

  it("returns zero only for a non-object", () => {
    expect(estimateTokens(null)).toBe(0);
  });
});
