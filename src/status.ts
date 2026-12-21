/**
 * Quota view for the status page and GET /status.
 *
 * Everything here derives from the registry plus the quota book: what each
 * provider allows, what we have spent, what the provider last told us is left.
 */
import { keysFor } from "./keys.ts";
import { effectiveLimits } from "./router.ts";
import type { QuotaBook } from "./quota.ts";
import type { Registry } from "./limits.ts";
import type { ModelLimits, ResolvedModel } from "./types.ts";

export interface StatusPayload {
  generated_at: string;
  limits_updated: string | null;
  groups: { name: string; description?: string; providers: string[] }[];
  providers: {
    id: string;
    display: string;
    status: string;
    docs: string | null;
    keys_configured: number;
    models: ResolvedModel[];
  }[];
}

export function buildStatus(
  registry: Registry,
  quota: QuotaBook,
  now = Date.now(),
): StatusPayload {
  const providers = registry.providers().map((provider) => {
    const keys = keysFor(provider);
    const models: ResolvedModel[] = provider.models.map((model) => {
      const limits: ModelLimits = effectiveLimits(provider, model);
      const keyCount = Math.max(keys.length, 1);

      // Which counter rows actually exist for this provider. When the provider
      // shares one quota across keys (Google: per project) every key reads the
      // same row, so summing per key would report the same spend N times.
      const sharedQuota = provider.keys_share_quota === true;
      const rows = sharedQuota ? [0] : Array.from({ length: keyCount }, (_, i) => i);

      let usedMinute = 0;
      let usedDay = 0;
      let usedTokensMinute = 0;
      let usedTokensDay = 0;
      // null until at least one row has actually reported a header value.
      let remainingRequests: number | null = null;
      let remainingTokens: number | null = null;
      let earliestReset: number | null = null;
      let blockedUntil = 0;
      let consecutiveErrors = 0;
      let lastStatus: number | null = null;
      let lastSeenAt: number | null = null;

      for (const storedKey of rows) {
        const snap = quota.snapshot(provider, model, storedKey, now);
        usedMinute += snap.usedMinute;
        usedDay += snap.usedDay;
        usedTokensMinute += snap.usedTokensMinute;
        usedTokensDay += snap.usedTokensDay;
        consecutiveErrors += snap.consecutiveErrors;
        blockedUntil = Math.max(blockedUntil, snap.blockedUntil);

        remainingRequests = addNullable(remainingRequests, snap.remainingRequests);
        remainingTokens = addNullable(remainingTokens, snap.remainingTokens);
        if (snap.resetRequestsAt !== null) {
          earliestReset =
            earliestReset === null ? snap.resetRequestsAt : Math.min(earliestReset, snap.resetRequestsAt);
        }
        if (snap.lastStatus !== null) lastStatus = snap.lastStatus;
        if (snap.lastSeenAt !== null) lastSeenAt = snap.lastSeenAt;
      }

      // Availability is judged per real key, because a key benched for bad
      // credentials is benched alone even when the quota row is shared. One key
      // still able to answer is enough to keep serving.
      let anyKeyFree = false;
      for (let k = 0; k < keyCount; k++) {
        if (quota.check(provider, model, limits, k, now).ok) {
          anyKeyFree = true;
          break;
        }
      }

      // No provider tells us everything; derive the rest from our own counts.
      if (remainingRequests === null && limits.rpm !== undefined) {
        // A shared cap is one cap, no matter how many keys reach it.
        const cap = sharedQuota ? limits.rpm : limits.rpm * keyCount;
        remainingRequests = Math.max(0, cap - usedMinute);
      }

      let unavailableReason: string | null = null;
      if (keys.length === 0) unavailableReason = "no API key configured";
      else if (provider.status === "no-longer-free") {
        unavailableReason = "registry marks this provider as no longer free";
      } else if (!anyKeyFree) {
        unavailableReason =
          blockedUntil > now
            ? `cooling down for ${Math.ceil((blockedUntil - now) / 1000)}s`
            : "daily quota spent";
      }

      return {
        providerId: provider.id,
        providerDisplay: provider.display,
        modelId: model.id,
        groups: model.groups,
        scope: model.scope ?? "model",
        limits,
        usedMinute,
        usedDay,
        usedTokensMinute,
        usedTokensDay,
        remainingRequests,
        remainingTokens,
        windowResetAt: earliestReset ?? (blockedUntil > now ? blockedUntil : null),
        blockedUntil,
        consecutiveErrors,
        lastStatus,
        lastSeenAt,
        keysConfigured: keys.length,
        available: unavailableReason === null,
        unavailableReason,
      };
    });

    return {
      id: provider.id,
      display: provider.display,
      status: provider.status ?? "active",
      docs: provider.docs ?? null,
      keys_configured: keys.length,
      models,
    };
  });

  const groupNames = registry.groups();
  const groups = groupNames.map((name) => {
    const members = registry.groupMembers(name);
    const descriptions = registry.groupInfo(name)?.description;
    return {
      name,
      ...(descriptions ? { description: descriptions } : {}),
      providers: [...new Set(members.map((m) => m.provider.id))],
    };
  });

  return {
    generated_at: new Date(now).toISOString(),
    limits_updated: registry.file.updated ?? null,
    groups,
    providers,
  };
}

/** Sum header-reported remainings, staying null until one key reports. */
function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

/** Flat model list in OpenAI's /v1/models shape, group aliases included. */
export function listModels(registry: Registry) {
  const entries = registry.allModels().map(({ provider, model }) => ({
    id: `${provider.id}/${model.id}`,
    object: "model" as const,
    created: 0,
    owned_by: provider.id,
  }));

  const aliases = registry.groups().map((name) => ({
    id: name,
    object: "model" as const,
    created: 0,
    owned_by: "LLM Tier Router",
  }));

  return { object: "list", data: [...entries, ...aliases] };
}
