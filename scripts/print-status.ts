#!/usr/bin/env node
/**
 * Quota table in a terminal, from the same store the status page reads.
 * Useful when the proxy runs on a box you reach over SSH.
 *
 *   npm run status            read the on-disk counters (a running proxy's state)
 *   npm run status -- --reset wipe them
 */
import { loadEnvFile } from "../src/env.ts";
import { Registry } from "../src/limits.ts";
import { QuotaBook } from "../src/quota.ts";
import { buildStatus } from "../src/status.ts";
import { resolveBind } from "../src/server.ts";
import { keysFor } from "../src/keys.ts";

loadEnvFile();

const limitsPath = process.env.LIMITS_PATH ?? "limits.yaml";
const dbPath = process.env.DB_PATH ?? "data/quotas.sqlite";
const args = process.argv.slice(2);

const registry = Registry.load(limitsPath);
const quota = new QuotaBook(dbPath);

if (args.includes("--reset")) {
  quota.reset();
  console.log("counters reset");
}

const status = buildStatus(registry, quota);
const host = process.env.OPENLLMROUTER_HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 8787);
const bind = resolveBind(host, process.env.OPENLLMROUTER_KEY ?? "");

console.log(`LLM Tier Router · limits updated ${status.limits_updated ?? "unset"}`);
console.log(`db ${dbPath}`);
if (bind.ok && bind.exposed) {
  console.log(`note: this instance is configured to listen on ${host}:${port} behind a client key`);
}
console.log("");

const header = ["provider/model".padEnd(48), "rpm".padEnd(8), "min".padEnd(7), "rpd".padEnd(8), "day".padEnd(7), "keys", "state"];
console.log(header.join(" "));
console.log("-".repeat(104));

for (const provider of status.providers) {
  for (const m of provider.models) {
    const name = `${provider.id}/${m.modelId}`;
    const state = m.available
      ? "ready"
      : m.unavailableReason === "no API key configured"
        ? "no key"
        : m.unavailableReason === "registry marks this provider as no longer free"
          ? "stale tier"
          : "spent";

    console.log(
      [
        name.padEnd(48),
        (m.limits.rpm !== undefined ? String(m.limits.rpm) : "-").padEnd(8),
        `${m.usedMinute}`.padEnd(7),
        (m.limits.rpd !== undefined ? String(m.limits.rpd) : "-").padEnd(8),
        `${m.usedDay}`.padEnd(7),
        String(provider.keys_configured).padEnd(5),
        state,
      ].join(" "),
    );
  }
}

console.log("");
console.log("groups:");
for (const g of status.groups) {
  const live = g.providers.filter((id) => {
    const p = registry.provider(id);
    return p ? keysFor(p).length > 0 : false;
  });
  console.log(`  ${g.name.padEnd(18)} ${g.providers.length} providers, ${live.length} with a key${live.length < 2 ? "  (no failover available)" : ""}`);
}

const ready = status.providers.filter((p) => p.keys_configured > 0);
if (ready.length === 0) {
  console.log("");
  console.log("No provider keys found. Copy .env.example to .env and fill in at least one.");
}

quota.close();
