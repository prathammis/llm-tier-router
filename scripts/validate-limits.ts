#!/usr/bin/env node
/**
 * CI gate for the limits registry: parse limits.yaml, report what it claims,
 * and fail on anything structurally wrong. A pull request that breaks the
 * schema fails here rather than at someone's first 429.
 *
 *   npm run validate:limits
 */
import { Registry, LimitsError } from "../src/limits.ts";
import { effectiveLimits } from "../src/router.ts";
import { loadEnvFile } from "../src/env.ts";
import { keysFor } from "../src/keys.ts";

loadEnvFile();

const path = process.argv[2] ?? "limits.yaml";

try {
  const registry = Registry.load(path);
  const providers = registry.providers();
  const groups = registry.groups();

  let models = 0;
  let withLimits = 0;
  let noLimits: string[] = [];

  for (const provider of providers) {
    for (const model of provider.models) {
      models++;
      const limits = effectiveLimits(provider, model);
      if (Object.keys(limits).length > 0) withLimits++;
      else noLimits.push(`${provider.id}/${model.id}`);
    }
  }

  console.log(`limits.yaml is valid (version ${registry.file.version})`);
  console.log(`  updated:   ${registry.file.updated ?? "unset"}`);
  console.log(`  providers: ${providers.length}`);
  console.log(`  models:    ${models} (${withLimits} with a published limit)`);
  console.log(`  groups:    ${groups.join(", ")}`);

  const byStatus = new Map<string, string[]>();
  for (const p of providers) {
    const list = byStatus.get(p.status ?? "active") ?? [];
    list.push(p.id);
    byStatus.set(p.status ?? "active", list);
  }
  for (const [status, ids] of byStatus) {
    console.log(`  ${status.padEnd(15)} ${ids.join(", ")}`);
  }

  const configured = providers.filter((p) => keysFor(p).length > 0);
  console.log(
    configured.length > 0
      ? `  keys present:  ${configured.map((p) => `${p.id}(${keysFor(p).length})`).join(", ")}`
      : "  keys present:  none (the proxy will start but cannot answer)",
  );

  if (noLimits.length > 0) {
    console.log(`\nmodels with no limit (provider 429s will drive failover here):`);
    for (const id of noLimits) console.log(`  - ${id}`);
  }

  // Every group must be servable by more than one provider, or it is not a
  // group, it is a single point of failure with a nice name.
  const thin = groups
    .map((name) => ({ name, count: new Set(registry.groupMembers(name).map((m) => m.provider.id)).size }))
    .filter((g) => g.count < 2);
  if (thin.length > 0) {
    console.error(`\nWARNING: groups with a single provider (no failover possible):`);
    for (const g of thin) console.error(`  - ${g.name}`);
  }

  process.exit(0);
} catch (err) {
  if (err instanceof LimitsError) {
    console.error(`limits.yaml is invalid:\n  ${err.message}`);
    process.exit(1);
  }
  throw err;
}
