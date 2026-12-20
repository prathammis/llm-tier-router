/**
 * API key discovery. `PROVIDER_API_KEY` plus `PROVIDER_API_KEY_2`, `_3` ... so
 * a team with three Groq accounts gets three times the daily quota from one
 * env convention, and the router round-robins them.
 */
import type { ProviderEntry } from "./types.ts";

export function keysFor(provider: ProviderEntry, env: NodeJS.ProcessEnv = process.env): string[] {
  const base = provider.api_key_env;
  const out: string[] = [];

  const primary = env[base];
  if (primary && primary.trim() !== "") out.push(primary.trim());

  for (let i = 2; i < 32; i++) {
    const value = env[`${base}_${i}`];
    if (!value || value.trim() === "") continue;
    out.push(value.trim());
  }
  return out;
}

/** Which env var names a provider would read, for the status page. */
export function keyEnvNames(provider: ProviderEntry): string[] {
  return [provider.api_key_env, `${provider.api_key_env}_2`, `${provider.api_key_env}_3`];
}
