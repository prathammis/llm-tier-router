import { describe, expect, it } from "vitest";
import { parseDuration, parseRateLimitHeaders } from "../src/headers.ts";

describe("parseDuration", () => {
  it("reads bare seconds", () => {
    expect(parseDuration("30")).toBe(30_000);
    expect(parseDuration("1.5")).toBe(1500);
  });

  it("reads Groq/Google style durations", () => {
    expect(parseDuration("849s")).toBe(849_000);
    expect(parseDuration("1m")).toBe(60_000);
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("1d")).toBe(86_400_000);
    expect(parseDuration("1d1h")).toBe(90_000_000);
  });

  it("reads an ISO timestamp as a future duration", () => {
    const future = new Date(Date.now() + 10_000).toISOString();
    const parsed = parseDuration(future);
    expect(parsed).not.toBeNull();
    expect(parsed!).toBeGreaterThan(5_000);
    expect(parsed!).toBeLessThanOrEqual(11_000);
  });

  it("rejects nonsense instead of guessing", () => {
    expect(parseDuration("")).toBeNull();
    expect(parseDuration("soon")).toBeNull();
  });
});

describe("parseRateLimitHeaders", () => {
  it("understands the Groq/Google dialect: daily requests, per-minute tokens", () => {
    const headers = new Headers({
      "x-ratelimit-limit-requests": "14400",
      "x-ratelimit-remaining-requests": "14399",
      "x-ratelimit-reset-requests": "1d",
      "x-ratelimit-limit-tokens": "8000",
      "x-ratelimit-remaining-tokens": "5200",
      "x-ratelimit-reset-tokens": "40s",
    });

    const parsed = parseRateLimitHeaders(headers, {
      requests: "x-ratelimit-remaining-requests",
      tokens: "x-ratelimit-remaining-tokens",
      retry_after: "retry-after",
    });

    expect(parsed.remainingRequests).toBe(14_399);
    expect(parsed.remainingTokens).toBe(5200);
    expect(parsed.resetRequestsAt).toBeCloseTo(Date.now() + 86_400_000, -3);
    expect(parsed.resetTokensAt).toBeCloseTo(Date.now() + 40_000, -3);
  });

  it("understands the OpenRouter flat dialect", () => {
    const headers = new Headers({
      "x-ratelimit-limit": "50",
      "x-ratelimit-remaining": "7",
      "x-ratelimit-reset": "2026-12-21T00:00:00Z",
    });

    const parsed = parseRateLimitHeaders(headers, {
      limit: "x-ratelimit-limit",
      remaining: "x-ratelimit-remaining",
      reset: "x-ratelimit-reset",
    });

    expect(parsed.limitRequests).toBe(50);
    expect(parsed.remainingRequests).toBe(7);
    expect(parsed.resetRequestsAt).toBeDefined();
  });

  it("prefers the requests/tokens dialect when both are present", () => {
    const headers = new Headers({
      "x-ratelimit-remaining-requests": "12",
      "x-ratelimit-remaining": "999999",
    });
    const parsed = parseRateLimitHeaders(headers, {
      requests: "x-ratelimit-remaining-requests",
      remaining: "x-ratelimit-remaining",
    });
    expect(parsed.remainingRequests).toBe(12);
  });

  it("reads Retry-After as seconds", () => {
    const headers = new Headers({ "retry-after": "42" });
    const parsed = parseRateLimitHeaders(headers, { retry_after: "retry-after" });
    expect(parsed.retryAfterMs).toBe(42_000);
  });

  it("returns nothing invented when the provider says nothing", () => {
    const parsed = parseRateLimitHeaders(new Headers(), {
      requests: "x-ratelimit-remaining-requests",
    });
    expect(parsed.remainingRequests).toBeUndefined();
    expect(parsed.remainingTokens).toBeUndefined();
    expect(parsed.resetRequestsAt).toBeUndefined();
  });
});
