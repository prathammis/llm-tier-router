#!/usr/bin/env node
/**
 * Ask Google which models your key can actually address, and diff that against
 * what limits.yaml claims. Written because a curated model list is a claim, and
 * this project should check its own claims against the live API.
 *
 *   npm run check:google
 */
import { loadEnvFile } from "../src/env.ts";
import { Registry } from "../src/limits.ts";

async function main(): Promise<void> {
  loadEnvFile();

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    console.error("GEMINI_API_KEY is not set in .env — nothing to check against.");
    process.exit(1);
  }

  const url = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=400";
  const res = await fetch(url, { headers: { "x-goog-api-key": key } });

  if (!res.ok) {
    const body = await res.text();
    console.error(`Google returned ${res.status}: ${body.slice(0, 400)}`);
    console.error(
      "This is not a limits.yaml problem unless the key is wrong. Check the key and retry.",
    );
    process.exit(1);
  }

  const json = (await res.json()) as { models?: { name: string }[] };
  const live = new Set((json.models ?? []).map((m) => m.name.replace(/^models\//, "")));

  console.log(`Google lists ${live.size} model ids for this key.\n`);

  const registry = Registry.load(process.env.LIMITS_PATH ?? "limits.yaml");
  const google = registry.provider("google");
  if (!google) {
    console.error("limits.yaml has no `google` provider.");
    process.exit(1);
  }

  let dead = 0;
  console.log("limits.yaml claims for google:");
  for (const model of google.models) {
    const present = live.has(model.id);
    if (!present) dead++;
    console.log(
      `  ${present ? "live " : "DEAD"}  ${model.id.padEnd(28)} confidence=${model.confidence ?? "-"}`,
    );
  }

  if (dead > 0) {
    console.log(`\n${dead} of ${google.models.length} seeded model ids your key cannot address.`);
    console.log("Fix limits.yaml — do not paper over a model that does not exist.\n");
  }

  // Offer the real alternatives so the fix is a decision, not a scavenger hunt.
  const candidates = [...live].filter((id) => /gemini|gemma/i.test(id)).sort();
  console.log("model ids this key CAN address (filtered to gemini/gemma):");
  for (const id of candidates) console.log(`  ${id}`);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
