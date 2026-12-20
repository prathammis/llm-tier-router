import { describe, expect, it } from "vitest";
import { LimitsError, Registry, validateLimits } from "../src/limits.ts";
import { LIMITS_PATH } from "./helpers.ts";

const real = Registry.load(LIMITS_PATH);

describe("limits.yaml", () => {
  it("parses and carries the six seeded providers", () => {
    const ids = real.providers().map((p) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining(["groq", "google", "openrouter", "cerebras", "mistral", "github"]),
    );
  });

  it("declares groups the models actually reference", () => {
    expect(real.groups()).toEqual(
      expect.arrayContaining(["small-fast", "large-reasoning", "long-context", "vision"]),
    );
    for (const name of real.groups()) {
      expect(real.groupMembers(name).length).toBeGreaterThan(0);
    }
  });

  it("every provider names the env var its key comes from", () => {
    for (const p of real.providers()) {
      expect(p.api_key_env).toMatch(/^[A-Z0-9_]+$/);
    }
  });

  it("flags providers that are no longer free instead of hiding them", () => {
    const stale = real.providers().filter((p) => p.status === "no-longer-free");
    for (const p of stale) {
      expect(p.docs).toBeTruthy();
    }
  });
});

describe("Registry.resolve", () => {
  it("resolves a group name", () => {
    const hit = real.resolve("small-fast");
    expect(hit?.kind).toBe("group");
    if (hit?.kind === "group") {
      expect(hit.members.some((m) => m.provider.id === "groq")).toBe(true);
    }
  });

  it("resolves provider/model", () => {
    const hit = real.resolve("groq/gpt-oss-20b");
    expect(hit?.kind).toBe("model");
    if (hit?.kind === "model") {
      expect(hit.provider.id).toBe("groq");
      expect(hit.model.id).toBe("gpt-oss-20b");
    }
  });

  it("returns null for an unknown model", () => {
    expect(real.resolve("does-not-exist")).toBeNull();
  });
});

describe("validateLimits", () => {
  const base = {
    version: 1,
    groups: { "small-fast": {} },
    providers: [
      {
        id: "x",
        base_url: "https://example.com/v1",
        api_key_env: "X_API_KEY",
        models: [{ id: "m", groups: ["small-fast"] }],
      },
    ],
  };

  it("accepts a minimal valid file", () => {
    const file = validateLimits(base);
    expect(file.providers[0]!.style).toBe("openai");
    expect(file.providers[0]!.status).toBe("active");
  });

  it("rejects an unknown group reference", () => {
    const bad = structuredClone(base);
    bad.providers[0]!.models[0]!.groups = ["nope"];
    expect(() => validateLimits(bad)).toThrow(/undeclared group/);
  });

  it("rejects a negative limit", () => {
    const bad = structuredClone(base);
    (bad.providers[0]!.models[0] as Record<string, unknown>).limits = { rpm: -5 };
    expect(() => validateLimits(bad)).toThrow(/non-negative/);
  });

  it("rejects a duplicate provider id", () => {
    const bad = structuredClone(base);
    bad.providers.push(structuredClone(base.providers[0]!));
    expect(() => validateLimits(bad)).toThrow(/duplicate provider id/);
  });

  it("rejects a non-http base_url", () => {
    const bad = structuredClone(base);
    bad.providers[0]!.base_url = "example.com/v1";
    expect(() => validateLimits(bad)).toThrow(LimitsError);
  });

  it("strips a trailing slash from base_url", () => {
    const bad = structuredClone(base);
    bad.providers[0]!.base_url = "https://example.com/v1/";
    expect(validateLimits(bad).providers[0]!.base_url).toBe("https://example.com/v1");
  });
});
