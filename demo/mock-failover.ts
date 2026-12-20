#!/usr/bin/env node
/**
 * The failover demo, with no keys and no network.
 *
 * This is the artefact for Show HN: it runs the REAL router (same code the
 * server uses) against a mock upstream that behaves like a bad day on free
 * tiers, and prints which provider finally answered and how many it took.
 *
 *   npm run demo:mock
 *
 * For the same thing against real providers: npm run demo:live
 */
import { Registry } from "../src/limits.ts";
import { QuotaBook } from "../src/quota.ts";
import { NoRouteError, Router } from "../src/router.ts";
import type { Attempt } from "../src/types.ts";
import { exhaustStatus } from "../src/server.ts";
import { createMockUpstream } from "../src/mock-upstream.ts";
import { buildStatus } from "../src/status.ts";

const registry = Registry.load("limits.yaml");
const quota = new QuotaBook(":memory:");
const mock = createMockUpstream();

// Pretend the operator holds keys for five providers, two of them twice.
const FAKE_KEYS: Record<string, string> = {
  GROQ_API_KEY: "gsk_demo_1",
  GROQ_API_KEY_2: "gsk_demo_2",
  GEMINI_API_KEY: "g_demo_1",
  CEREBRAS_API_KEY: "c_demo_1",
  OPENROUTER_API_KEY: "or_demo_1",
  GITHUB_MODELS_TOKEN: "ghp_demo_1",
};
for (const [k, v] of Object.entries(FAKE_KEYS)) process.env[k] = v;

// cooldownMs is deliberately tiny so one run can demonstrate cooldown recovery;
// production defaults to 30s (see .env.example).
const COOLDOWN_MS = 50;
const BENCH_MS = 3_600_000;

const router = new Router(
  registry,
  quota,
  { maxAttempts: 8, cooldownMs: COOLDOWN_MS, benchMs: BENCH_MS, requestTimeoutMs: 0, allowUnverified: false },
  mock.fetch,
);

const line = (s = "") => console.log(s);
const rule = (n: number, title: string) =>
  line(`\n${"=".repeat(76)}\n  SCENARIO ${n}: ${title}\n${"=".repeat(76)}`);

/* ------------------------------------------------------------------ */

rule(1, "the client asks for a GROUP and never names a provider");
await ask("small-fast", "what is 18 * 7?");
line("  -> one attempt. The group alias is the whole client-facing API.");

rule(2, "the best provider returns 429; the request still succeeds");
mock.reset();
mock.programme(
  { model: "gemini-2.5-flash-lite" },
  { status: 429, errorBody: "Rate limit reached", headers: { "retry-after": "30" } },
  1,
);
await ask("small-fast", "summarise: the build is red");
line("  -> one wasted attempt, then the next provider in the group answered.");

rule(3, "that provider is now cooling down; later requests skip it entirely");
for (let i = 1; i <= 3; i++) {
  line(`\n  request ${i} of 3:`);
  await ask("small-fast", `ping ${i}`);
}
line(`  -> no 429 was re-fetched to discover what we already knew. Google stayed`);
line(`     out of the chain until its Retry-After window expired.`);

rule(4, "one revoked key does not write off a provider");
mock.reset();
// Groq key #1 has been revoked, key #2 is fine.
mock.programme({ authorization: "Bearer gsk_demo_1" }, { status: 401, errorBody: "invalid api key" }, 10);
await ask("groq/gpt-oss-20b", "rename this variable: x");
line("  -> a naive router reports \"Groq is broken\". This one found the working key.");

rule(5, "a provider stuck 500ing gets benched, not retried all afternoon");
mock.reset();
mock.programme({ host: "api.cerebras.ai" }, { status: 500, errorBody: "internal server error" }, 10);
for (let i = 1; i <= 4; i++) {
  line(`\n  request ${i} of 4, pinned to Cerebras so it cannot be dodged:`);
  await ask("cerebras/llama-3.1b", "ping");
  if (i < 4) await sleep(COOLDOWN_MS + 10); // let the cooldown lapse so the next attempt happens
}
line(`  -> on the third consecutive hard failure the pair is benched for`);
line(`     BENCH_SECONDS (default 1h). A dead free tier stops eating attempts.`);

rule(6, "every provider is out — the failure is honest, not dressed up");
mock.reset();
mock.programme(
  {},
  { status: 429, errorBody: "Rate limit exceeded", headers: { "retry-after": "1800" } },
  30,
);
const rateLimitedChain = await failingAttempts("small-fast");
line(`  -> the server would answer HTTP ${exhaustStatus(rateLimitedChain)} with Retry-After,`);
line("     because every provider in the chain was genuinely rate limited.");

mock.reset();
mock.programme({}, { status: 503, errorBody: "upstream unavailable" }, 30);
const brokenChain = await failingAttempts("small-fast");
line(`  -> the same shape of failure where providers are DOWN instead yields HTTP`);
line(`     ${exhaustStatus(brokenChain)}, not 429. A client told "slow down" when the`);
line('     truth is "upstream is broken" retries against the wrong thing.');

rule(7, "a group is a failover chain you can read before using it");
for (const group of ["small-fast", "large-reasoning"]) {
  line(`\n  "${group}", in the order it would be tried:`);
  for (const c of router.candidates(group)) {
    const p = c.model.priority ?? c.provider.priority ?? 0;
    line(`    ${`${c.provider.id}/${c.model.id}`.padEnd(50)} priority ${p}`);
  }
}
line("\n  breadth-first: the best model of every provider before any provider's second.");

rule(8, "quota after the run — this is what GET / renders");
const status = buildStatus(registry, quota);
for (const p of status.providers) {
  if (p.keys_configured === 0) continue;
  for (const m of p.models) {
    const cap = m.limits.rpm !== undefined ? `/${m.limits.rpm}` : "";
    line(
      `    ${(p.id + "/" + m.modelId).padEnd(50)} ${String(m.usedMinute).padStart(3)}${cap.padEnd(5)} min` +
        `  ${String(m.usedDay).padStart(3)}/day  ${m.available ? "ready" : "unavailable"}` +
        `${m.available ? "" : ` (${m.unavailableReason})`}`,
    );
  }
}

line("\nattempt log — this is what GET /attempts returns:");
for (const a of quota.recentAttempts(14)) {
  line(
    `    ${String(a.provider).padEnd(11)} ${String(a.model).padEnd(36)} key#${String(a.key_index).padEnd(2)} ` +
      `${String(a.status).padStart(3)} ${String(a.kind).padEnd(15)} ${String(a.latency_ms).padStart(4)}ms`,
  );
}

quota.close();

/* ------------------------------------------------------------------ */

async function ask(
  model: string,
  prompt: string,
  options: { forceProvider?: string } = {},
): Promise<boolean> {
  const started = Date.now();
  try {
    const result = await router.complete(
      { model, messages: [{ role: "user", content: prompt }], stream: false, extra: {} },
      options,
    );
    const content = (result.body as { choices?: { message: { content: string } }[] })?.choices?.[0]
      ?.message?.content;
    line(
      `    answered by ${result.target.provider.id}/${result.target.model.id} ` +
        `(key #${result.target.keyIndex}) in ${Date.now() - started}ms`,
    );
    line(`    chain:  ${trail(result.attempts)}`);
    line(`    reply:  ${String(content).slice(0, 62)}`);
    return true;
  } catch (err) {
    if (err instanceof NoRouteError) {
      line(`    FAILED after ${err.attempts.length} attempts`);
      line(`    chain:  ${trail(err.attempts)}`);
      const first = err.attempts.find((a) => a.detail);
      if (first?.detail) line(`    detail: ${first.detail.slice(0, 92)}`);
      return false;
    }
    throw err;
  }
}

function trail(attempts: Attempt[]) {
  return attempts
    .map((a) => `${a.provider}#${a.keyIndex}[${a.kind}${a.status ? ` ${a.status}` : ""}]`)
    .join(" -> ");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Run a request expected to fail, and hand back its attempt chain. */
async function failingAttempts(model: string): Promise<Attempt[]> {
  try {
    await router.complete(
      { model, messages: [{ role: "user", content: "ping" }], stream: false, extra: {} },
      {},
    );
    line("  (unexpectedly succeeded)");
    return [];
  } catch (err) {
    if (err instanceof NoRouteError) {
      line(`    chain:  ${trail(err.attempts)}`);
      return err.attempts;
    }
    throw err;
  }
}
