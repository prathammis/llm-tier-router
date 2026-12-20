import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoRouteError } from "../src/router.ts";
import { chatRequest, installFakeKeys, makeHarness, type Harness } from "./helpers.ts";

let restoreKeys: () => void;
let h: Harness;

beforeEach(() => {
  restoreKeys = installFakeKeys();
  h = makeHarness({ cooldownMs: 1000, benchMs: 60_000 });
});
afterEach(() => {
  h.close();
  restoreKeys();
});

describe("failover", () => {
  it("answers from a provider on the first attempt", async () => {
    const result = await h.router.complete(chatRequest("small-fast"));
    expect(result.status).toBe(200);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]!.kind).toBe("ok");
  });

  it("prefers the highest-priority provider in a group", async () => {
    // gemini-2.5-flash-lite (90) outranks groq's gpt-oss-20b (88) in small-fast.
    const result = await h.router.complete(chatRequest("small-fast"));
    expect(result.target.provider.id).toBe("google");
    expect(result.target.model.id).toBe("gemini-2.5-flash-lite");
  });

  it("moves to the next provider when the first returns 429", async () => {
    h.mock.programme({ model: "gemini-2.5-flash-lite" }, { status: 429, errorBody: "rate limit" });

    const result = await h.router.complete(chatRequest("small-fast"));

    expect(result.target.provider.id).not.toBe("google");
    expect(result.attempts.map((a) => a.provider)).toEqual(["google", expect.any(String)]);
    expect(result.attempts[0]!.kind).toBe("rate_limited");
    expect(result.attempts[1]!.kind).toBe("ok");
  });

  it("keeps going through several dead providers before succeeding", async () => {
    h.mock.programme({ model: "gemini-2.5-flash-lite" }, { status: 429 }, 1);
    h.mock.programme({ model: "gpt-oss-20b" }, { status: 503, errorBody: "overloaded" }, 1);
    h.mock.programme({ model: "llama-3.1b" }, { status: 500 }, 1);

    const result = await h.router.complete(chatRequest("small-fast"), {});
    expect(result.attempts.length).toBeGreaterThanOrEqual(3);
    expect(result.attempts.at(-1)!.kind).toBe("ok");
  });

  it("throws with the full attempt trail when nothing works", async () => {
    h.mock.programme({}, { status: 429, errorBody: "daily quota exhausted" }, 20);

    const err = await h.router.complete(chatRequest("small-fast")).catch((e) => e);
    expect(err).toBeInstanceOf(NoRouteError);
    expect((err as NoRouteError).attempts.length).toBeGreaterThan(1);
    expect((err as Error).message).toMatch(/every provider in "small-fast" failed/);
  });

  it("treats a network failure as a failure and fails over", async () => {
    h.mock.programme({ model: "gemini-2.5-flash-lite" }, { throwNetwork: true }, 1);

    const result = await h.router.complete(chatRequest("small-fast"));
    expect(result.attempts[0]!.kind).toBe("network_error");
    expect(result.attempts.at(-1)!.kind).toBe("ok");
  });

  it("stops at maxAttempts rather than walking the whole registry", async () => {
    h.close();
    h = makeHarness({ maxAttempts: 2 });
    h.mock.programme({}, { status: 429 }, 20);

    const err = (await h.router.complete(chatRequest("small-fast")).catch((e) => e)) as NoRouteError;
    expect(err.attempts).toHaveLength(2);
  });

  it("skips a provider marked no-longer-free without sending anything", async () => {
    // Mistral IS a member of small-fast, so it is a real candidate that the
    // registry has to veto — not a trivially-absent one.
    const candidates = h.router.candidates("small-fast");
    expect(candidates.some((c) => c.provider.id === "mistral")).toBe(true);

    const result = await h.router.complete(chatRequest("small-fast"));
    expect(h.mock.hostsSeen()).not.toContain("api.mistral.ai");
    expect(result.attempts.some((a) => a.provider === "mistral")).toBe(false);
  });

  it("tries a no-longer-free provider when allowUnverified is set", async () => {
    h.close();
    h = makeHarness({ allowUnverified: true, maxAttempts: 20 });
    // Mistral answers 401 exactly as it does in real life today. Pinning the
    // provider proves the registry stopped vetoing it once opted in.
    await h.router
      .complete(chatRequest("small-fast"), { forceProvider: "mistral" })
      .catch(() => undefined);
    expect(h.mock.hostsSeen()).toContain("api.mistral.ai");
  });

  it("does not invent a provider for an unknown model", async () => {
    const err = (await h.router.complete(chatRequest("gpt-9-turbo")).catch((e) => e)) as NoRouteError;
    expect(err.message).toMatch(/unknown model/);
    expect(h.mock.calls).toHaveLength(0);
  });

  it("refuses when no key is configured for any provider in the group", async () => {
    restoreKeys();
    restoreKeys = installFakeKeys({});
    h.close();
    h = makeHarness();

    const err = (await h.router.complete(chatRequest("small-fast")).catch((e) => e)) as NoRouteError;
    expect(err.message).toMatch(/no provider available/);
    expect(h.mock.calls).toHaveLength(0);
  });
});

describe("key rotation", () => {
  it("spends multiple keys evenly instead of hammering the first", async () => {
    restoreKeys();
    restoreKeys = installFakeKeys({
      GROQ_API_KEY: "gsk_a",
      GROQ_API_KEY_2: "gsk_b",
      GROQ_API_KEY_3: "gsk_c",
    });
    h.close();
    h = makeHarness();

    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await h.router.complete(chatRequest("groq/gpt-oss-20b"));
      seen.push(r.attempts[0]!.provider === "groq" ? h.mock.calls[i]!.authorization : undefined);
    }

    const used = new Set(seen);
    expect(used.size).toBe(3);
    expect(used).toEqual(new Set(["Bearer gsk_a", "Bearer gsk_b", "Bearer gsk_c"]));
  });

  it("falls to the next key when one is rejected, without benching the provider", async () => {
    restoreKeys();
    restoreKeys = installFakeKeys({
      GROQ_API_KEY: "gsk_bad",
      GROQ_API_KEY_2: "gsk_good",
    });
    h.close();
    h = makeHarness();

    h.mock.programme(
      { authorization: "Bearer gsk_bad" },
      { status: 401, errorBody: "invalid api key" },
      10,
    );

    // A bad key must not write off the provider: the same model is retried
    // against the next key within the same request.
    const result = await h.router.complete(chatRequest("groq/gpt-oss-20b"));
    expect(result.attempts[0]!.kind).toBe("auth_failed");
    expect(result.attempts[0]!.keyIndex).toBe(0);
    expect(result.attempts[1]!.kind).toBe("ok");
    expect(result.attempts[1]!.keyIndex).toBe(1);
    expect(result.target.apiKey).toBe("gsk_good");
  });
});

describe("breadth-first ordering", () => {
  it("visits a different provider before repeating one", async () => {
    h.mock.programme({}, { status: 429 }, 6);
    await h.router.complete(chatRequest("large-reasoning")).catch((e) => e);

    const hosts = h.mock.hostsSeen();
    // Never two consecutive calls to the same host while others remain untried.
    for (let i = 1; i < hosts.length; i++) {
      expect(hosts[i]).not.toBe(hosts[i - 1]);
    }
    expect(new Set(hosts).size).toBeGreaterThan(2);
  });
});

describe("forced provider", () => {
  it("only attempts the pinned provider", async () => {
    const result = await h.router.complete(chatRequest("small-fast"), { forceProvider: "cerebras" });
    expect(result.target.provider.id).toBe("cerebras");
    expect(h.mock.hostsSeen()).toEqual(["api.cerebras.ai"]);
  });

  it("errors clearly when the pinned provider has no key", async () => {
    restoreKeys();
    restoreKeys = installFakeKeys({ GROQ_API_KEY: "gsk_only" });
    h.close();
    h = makeHarness();

    const err = (await h.router
      .complete(chatRequest("small-fast"), { forceProvider: "cerebras" })
      .catch((e) => e)) as NoRouteError;
    expect(err.message).toMatch(/no configured key/);
  });
});
