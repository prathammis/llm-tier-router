#!/usr/bin/env node
/**
 * The same failover, against real providers. Put at least Groq and Gemini
 * keys in .env, then:
 *
 *   npm run demo:live
 *
 * It sends several requests through the real router and prints which provider
 * actually answered. Groq is very fast and its free tier is genuinely
 * generous, so failover usually only fires when you hammer it past the RPM.
 */
import { loadEnvFile } from "../src/env.ts";
import { Registry } from "../src/limits.ts";
import { QuotaBook } from "../src/quota.ts";
import { NoRouteError, Router } from "../src/router.ts";
import type { Attempt } from "../src/types.ts";

loadEnvFile();

const registry = Registry.load("limits.yaml");
const quota = new QuotaBook("data/quotas.sqlite");
const router = new Router(registry, quota, {
  maxAttempts: 6,
  cooldownMs: 30_000,
  benchMs: 3_600_000,
  requestTimeoutMs: 45_000,
  allowUnverified: false,
});

const GROUPS = process.argv[2] ?? "small-fast";
const REQUESTS = Number(process.argv[3] ?? 6);

const present = registry
  .providers()
  .filter((p) => process.env[p.api_key_env] && process.env[p.api_key_env]!.trim() !== "")
  .map((p) => p.id);

console.log(`LLM Tier Router live demo`);
console.log(`keys present: ${present.length > 0 ? present.join(", ") : "NONE"}`);

if (present.length === 0) {
  console.log(
    [
      "",
      "Nothing to talk to. Copy .env.example to .env and add at least one key:",
      "",
      "    GEMINI_API_KEY=...   (free, no card, a few minutes at aistudio.google.com)",
      "    GROQ_API_KEY=...     (free, no card, console.groq.com)",
      "",
      "Then:  npm run demo:live",
      "Or see the failover with no keys at all:  npm run demo:mock",
    ].join("\n"),
  );
  quota.close();
  process.exit(1);
}

console.log(`group "${GROUPS}", ${REQUESTS} requests, real network\n`);

let ok = 0;
let failed = 0;
const winners = new Map<string, number>();

for (let i = 1; i <= REQUESTS; i++) {
  const prompt = i % 3 === 0 ? "reply with the word \"latency\"" : `ping ${i}`;
  const started = Date.now();
  try {
    const result = await router.complete({
      model: GROUPS,
      messages: [{ role: "user", content: prompt }],
      stream: false,
      extra: {},
    });
    const elapsed = Date.now() - started;
    ok++;
    const key = `${result.target.provider.id}/${result.target.model.id}`;
    winners.set(key, (winners.get(key) ?? 0) + 1);

    const content = (result.body as { choices?: { message: { content: string } }[] })?.choices?.[0]
      ?.message?.content ?? "";
    const attempts =
      result.attempts.length === 1
        ? "1 attempt"
        : `${result.attempts.length} attempts (${result.attempts.map((a) => a.provider).join(" -> ")})`;
    console.log(`  ✓ ${key.padEnd(40)} ${elapsed}ms  ${attempts}`);
    if (content.trim()) console.log(`      ${content.trim().slice(0, 60)}`);
  } catch (err) {
    failed++;
    if (err instanceof NoRouteError) {
      console.log(`  ✗ ${GROUPS} — every provider failed:`);
      console.log(`      ${trail(err.attempts)}`);
      const first = err.attempts.find((a) => a.detail);
      if (first?.detail) console.log(`      ${first.detail.slice(0, 110)}`);
    } else {
      console.log(`  ✗ ${(err as Error).message}`);
    }
  }
  // Small delay so the demo does not hammer past every limit instantly.
  await sleep(700);
}

console.log(`\n${ok}/${REQUESTS} succeeded`);
if (winners.size > 1) {
  console.log("failover engaged — more than one provider answered:");
  for (const [key, n] of [...winners.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${key} × ${n}`);
  }
}

quota.close();

function trail(attempts: Attempt[]) {
  return attempts
    .map((a) => `${a.provider}[${a.kind}${a.status ? ` ${a.status}` : ""}]`)
    .join(" -> ");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
