import { describe, expect, it } from "vitest";
import { resolveBind } from "../src/server.ts";

describe("resolveBind", () => {
  it("allows loopback with no key — your machine, your quota", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      const result = resolveBind(host, "");
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.exposed).toBe(false);
    }
  });

  it("refuses a public bind with no key", () => {
    for (const host of ["0.0.0.0", "192.168.1.20", ""] as const) {
      const result = resolveBind(host, "");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toMatch(/without a client key/);
    }
  });

  it("allows a public bind when a key is set", () => {
    const result = resolveBind("0.0.0.0", "sekret");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.exposed).toBe(true);
  });

  it("treats a whitespace-only key as no key", () => {
    // A .env line like OPENLLMROUTER_KEY=" " must not read as protected.
    expect(resolveBind("0.0.0.0", " ").ok).toBe(false);
  });
});
