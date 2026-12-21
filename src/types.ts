/**
 * Shared types. Keep this file boring: it is the contract between the limits
 * registry, the quota book, the provider adapters and the router.
 */

/** How a provider's OpenAI-compatible surface differs from the plain one. */
export type ProviderStyle = "openai" | "gemini";

/** Lifecycle truth about a provider. Free tiers rot; the registry says so. */
export type ProviderStatus = "active" | "trial" | "no-longer-free";

export interface HeaderLimits {
  /** Header carrying remaining requests for the *daily* window (Groq, Google). */
  requests?: string;
  /** Header carrying remaining tokens for the *per-minute* window (Groq, Google). */
  tokens?: string;
  /** Flat style: x-ratelimit-limit / -remaining / -reset (OpenRouter). */
  limit?: string;
  remaining?: string;
  reset?: string;
  retry_after?: string;
}

export interface ModelLimits {
  /** Requests per minute. */
  rpm?: number;
  /** Requests per day (UTC). */
  rpd?: number;
  /** Tokens per minute. */
  tpm?: number;
  /** Tokens per day. */
  tpd?: number;
}

export interface ModelEntry {
  /** Provider-side model id, e.g. `llama-3.1-8b-instant`. */
  id: string;
  /** Equivalence groups this model belongs to, e.g. `small-fast`. */
  groups: string[];
  limits?: ModelLimits;
  /** Are the limits per model or shared across the whole account? */
  scope?: "model" | "account";
  /** Higher wins when several providers serve the same group. */
  priority?: number;
  confidence?: "high" | "medium" | "low";
  notes?: string;
}

export interface ProviderEntry {
  id: string;
  display: string;
  base_url: string;
  style: ProviderStyle;
  /** Env var holding the API key. `_2`, `_3` ... are extra keys to rotate. */
  api_key_env: string;
  docs?: string;
  status?: ProviderStatus;
  priority?: number;
  /** Account-wide limits inherited by models that do not state their own. */
  default_limits?: ModelLimits;
  /**
   * Whether all keys of this provider share one quota counter.
   *
   * Most providers: one API key = one account = its own quota, so two keys
   * genuinely double the daily allowance (keys_share_quota absent/false).
   *
   * Google is the exception: free quota is applied *per project*, not per key,
   * and several keys inside one project spend the same allowance. Sharing the
   * counter there is deliberately conservative — it can under-use quota, but it
   * never hammers past a real project cap, and "avoid being banned" is the point.
   */
  keys_share_quota?: boolean;
  header_limits?: HeaderLimits;
  /** Headers some providers want, e.g. OpenRouter's x-title / x-referer. */
  extra_headers?: Record<string, string>;
  models: ModelEntry[];
}

export interface GroupEntry {
  description?: string;
}

export interface LimitsFile {
  version: number;
  updated?: string;
  groups: Record<string, GroupEntry>;
  providers: ProviderEntry[];
}

export interface ChatMessage {
  role: string;
  content: unknown;
  name?: string;
}

/** The client request, already parsed and validated. */
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stop?: string | string[];
  /** Unrecognised fields are forwarded upstream verbatim. */
  extra: Record<string, unknown>;
}

/** A concrete (provider, model, key) target the router may attempt. */
export interface Target {
  provider: ProviderEntry;
  model: ModelEntry;
  keyIndex: number;
  apiKey: string | undefined;
}

export type FailureKind =
  | "rate_limited"
  | "quota_exhausted"
  | "auth_failed"
  | "model_unavailable"
  | "provider_error"
  | "network_error"
  | "local_budget"
  | "no_keys";

export interface Attempt {
  provider: string;
  model: string;
  keyIndex: number;
  status: number;
  kind: FailureKind | "ok";
  latencyMs: number;
  detail?: string;
  retryAfterMs?: number;
}

export interface UpstreamResult {
  target: Target;
  status: number;
  attempts: Attempt[];
  /** Parsed JSON body in OpenAI chat-completion shape. Absent when streaming. */
  body?: unknown;
  /** Raw upstream stream, for piping straight through. */
  streamBody?: ReadableStream<Uint8Array>;
  latencyMs: number;
}

export interface ResolvedModel {
  providerId: string;
  providerDisplay: string;
  modelId: string;
  groups: string[];
  scope: "model" | "account";
  limits: ModelLimits;
  /** Local counters, merged with whatever the provider last told us. */
  usedMinute: number;
  usedDay: number;
  usedTokensMinute: number;
  usedTokensDay: number;
  /** Header-derived truth, null until a response gives us one. */
  remainingRequests: number | null;
  remainingTokens: number | null;
  windowResetAt: number | null;
  blockedUntil: number | null;
  consecutiveErrors: number;
  lastStatus: number | null;
  lastSeenAt: number | null;
  keysConfigured: number;
  available: boolean;
  unavailableReason: string | null;
}
