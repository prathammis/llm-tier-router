/**
 * Test helpers. Tests never touch the network and never need real keys:
 * they inject fake keys into process.env and a mock upstream into the Router.
 */
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { Registry } from "../src/limits.ts";
import { QuotaBook } from "../src/quota.ts";
import { Router, type RouterConfig } from "../src/router.ts";
import { createMockUpstream, type MockUpstream } from "../src/mock-upstream.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const LIMITS_PATH = resolve(here, "..", "limits.yaml");

/** Keys the registry expects, set to obvious fakes. */
export function fakeKeys(): Record<string, string> {
  return {
    GROQ_API_KEY: "gsk_test_groq",
    GEMINI_API_KEY: "g_test_gemini",
    OPENROUTER_API_KEY: "sk-or-test",
    CEREBRAS_API_KEY: "cerebras_test",
    MISTRAL_API_KEY: "mistral_test",
    GITHUB_MODELS_TOKEN: "ghp_test",
  };
}

export function installFakeKeys(env: Record<string, string> = fakeKeys()): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  // Never let a real .env leak into a test run.
  saved.ALLOW_UNVERIFIED_PROVIDERS = process.env.ALLOW_UNVERIFIED_PROVIDERS;
  process.env.ALLOW_UNVERIFIED_PROVIDERS = "";
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

export interface Harness {
  registry: Registry;
  quota: QuotaBook;
  router: Router;
  mock: MockUpstream;
  close(): void;
}

export function makeHarness(config: Partial<RouterConfig> = {}): Harness {
  const registry = Registry.load(LIMITS_PATH);
  const quota = new QuotaBook(":memory:");
  const mock = createMockUpstream();
  const router = new Router(
    registry,
    quota,
    {
      maxAttempts: 6,
      cooldownMs: 1000,
      benchMs: 60_000,
      requestTimeoutMs: 0,
      allowUnverified: false,
      ...config,
    },
    mock.fetch,
  );
  return {
    registry,
    quota,
    router,
    mock,
    close: () => quota.close(),
  };
}

export function chatRequest(model: string, text = "hello") {
  return {
    model,
    messages: [{ role: "user", content: text }],
    stream: false,
    extra: {},
  };
}
