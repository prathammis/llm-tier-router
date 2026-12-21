/**
 * Loads and validates the community limits YAML. The YAML is the project's
 * actual product: every number in it came from a provider's docs and every
 * stale number is a bug someone can fix with a pull request.
 */
import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import type {
  GroupEntry,
  LimitsFile,
  ModelEntry,
  ModelLimits,
  ProviderEntry,
  ProviderStyle,
} from "./types.ts";

const STYLES: ProviderStyle[] = ["openai", "gemini"];
const STATUSES = ["active", "trial", "no-longer-free"];

export class LimitsError extends Error {}

export class Registry {
  readonly file: LimitsFile;
  /** `provider:model` -> target pieces. */
  private readonly byModel = new Map<string, { provider: ProviderEntry; model: ModelEntry }>();
  /** group -> members, in the order declared in the YAML. */
  private readonly byGroup = new Map<string, { provider: ProviderEntry; model: ModelEntry }[]>();

  constructor(file: LimitsFile) {
    this.file = file;
    for (const provider of file.providers) {
      for (const model of provider.models) {
        const key = `${provider.id}:${model.id}`;
        if (this.byModel.has(key)) {
          throw new LimitsError(`duplicate model entry ${key}`);
        }
        this.byModel.set(key, { provider, model });
        for (const group of model.groups) {
          const list = this.byGroup.get(group) ?? [];
          list.push({ provider, model });
          this.byGroup.set(group, list);
        }
      }
    }
  }

  static load(path: string): Registry {
    const raw = readFileSync(path, "utf8");
    let parsed: unknown;
    try {
      parsed = yaml.load(raw);
    } catch (err) {
      throw new LimitsError(`could not parse ${path}: ${(err as Error).message}`);
    }
    const file = validateLimits(parsed);
    return new Registry(file);
  }

  providers(): ProviderEntry[] {
    return this.file.providers;
  }

  provider(id: string): ProviderEntry | undefined {
    return this.file.providers.find((p) => p.id === id);
  }

  groups(): string[] {
    return Object.keys(this.file.groups);
  }

  groupInfo(name: string): GroupEntry | undefined {
    return this.file.groups[name];
  }

  /** Members of an equivalence group, flattened across providers. */
  groupMembers(name: string) {
    return this.byGroup.get(name) ?? [];
  }

  /**
   * Resolve the `model` a client asked for. Accepts `provider/model`,
   * a bare provider model id, or a group name.
   */
  resolve(
    name: string,
  ): { kind: "group"; members: { provider: ProviderEntry; model: ModelEntry }[] } | { kind: "model"; provider: ProviderEntry; model: ModelEntry } | null {
    const trimmed = name.trim();

    const slash = trimmed.indexOf("/");
    if (slash > 0) {
      const providerId = trimmed.slice(0, slash);
      const modelId = trimmed.slice(slash + 1);
      const hit = this.byModel.get(`${providerId}:${modelId}`);
      if (hit) return { kind: "model", ...hit };
    }

    const members = this.byGroup.get(trimmed);
    if (members && members.length > 0) return { kind: "group", members };

    // Bare model id, only if it is unambiguous across providers.
    const matches = [...this.byModel.values()].filter((m) => m.model.id === trimmed);
    if (matches.length === 1) {
      const hit = matches[0]!;
      return { kind: "model", ...hit };
    }
    if (matches.length > 1) {
      throw new LimitsError(
        `model "${trimmed}" is ambiguous across providers ${matches
          .map((m) => m.provider.id)
          .join(", ")}; use provider/model`,
      );
    }
    return null;
  }

  /** All provider/model pairs, for GET /v1/models. */
  allModels() {
    return [...this.byModel.values()];
  }
}

export function validateLimits(input: unknown): LimitsFile {
  if (typeof input !== "object" || input === null) {
    throw new LimitsError("limits file must be a mapping");
  }
  const raw = input as Record<string, unknown>;

  if (raw.version !== 1) {
    throw new LimitsError(`unsupported limits version ${String(raw.version)} (expected 1)`);
  }
  if (typeof raw.groups !== "object" || raw.groups === null) {
    throw new LimitsError("`groups` must be a mapping of group name -> metadata");
  }
  if (!Array.isArray(raw.providers)) {
    throw new LimitsError("`providers` must be a list");
  }

  const groups: Record<string, GroupEntry> = {};
  for (const [name, meta] of Object.entries(raw.groups)) {
    groups[name] = typeof meta === "object" && meta !== null ? (meta as GroupEntry) : {};
  }

  const providers: ProviderEntry[] = raw.providers.map((entry, i) => {
    const label = `providers[${i}]`;
    if (typeof entry !== "object" || entry === null) {
      throw new LimitsError(`${label} must be a mapping`);
    }
    const p = entry as Record<string, unknown>;
    const id = requiredString(p.id, `${label}.id`);
    const base = requiredString(p.base_url, `${label}.base_url`);
    if (!/^https?:\/\//.test(base)) {
      throw new LimitsError(`${label}.base_url must be an http(s) URL`);
    }
    const style = (p.style ?? "openai") as ProviderStyle;
    if (!STYLES.includes(style)) {
      throw new LimitsError(`${label}.style must be one of ${STYLES.join(", ")}`);
    }
    if (!Array.isArray(p.models) || p.models.length === 0) {
      throw new LimitsError(`${label}.models must be a non-empty list`);
    }

    const models: ModelEntry[] = p.models.map((m, j) => {
      const mLabel = `${label}.models[${j}]`;
      if (typeof m !== "object" || m === null) throw new LimitsError(`${mLabel} must be a mapping`);
      const mm = m as Record<string, unknown>;
      const modelId = requiredString(mm.id, `${mLabel}.id`);
      if (!Array.isArray(mm.groups) || mm.groups.length === 0) {
        throw new LimitsError(`${mLabel}.groups must be a non-empty list`);
      }
      for (const g of mm.groups) {
        if (groups[g as string] === undefined) {
          throw new LimitsError(`${mLabel}.groups references undeclared group "${String(g)}"`);
        }
      }
      const limits = parseLimits(mm.limits, `${mLabel}.limits`);
      const scope = (mm.scope ?? "model") as "model" | "account";
      if (scope !== "model" && scope !== "account") {
        throw new LimitsError(`${mLabel}.scope must be "model" or "account"`);
      }
      return {
        id: modelId,
        groups: mm.groups.map(String),
        ...(Object.keys(limits).length ? { limits } : {}),
        scope,
        ...(typeof mm.priority === "number" ? { priority: mm.priority } : {}),
        ...(mm.confidence === "high" || mm.confidence === "medium" || mm.confidence === "low"
          ? { confidence: mm.confidence }
          : {}),
        ...(typeof mm.notes === "string" ? { notes: mm.notes } : {}),
      };
    });

    const status: NonNullable<ProviderStatus> =
      p.status === undefined ? "active" : (p.status as NonNullable<ProviderStatus>);
    if (!(STATUSES as string[]).includes(status)) {
      throw new LimitsError(`${label}.status must be one of ${STATUSES.join(", ")}`);
    }

    return {
      id,
      display: typeof p.display === "string" ? p.display : id,
      base_url: base.replace(/\/+$/, ""),
      style,
      api_key_env: requiredString(p.api_key_env, `${label}.api_key_env`),
      ...(typeof p.docs === "string" ? { docs: p.docs } : {}),
      status,
      ...(typeof p.priority === "number" ? { priority: p.priority } : {}),
      ...(typeof p.header_limits === "object" && p.header_limits !== null
        ? { header_limits: p.header_limits as ProviderEntry["header_limits"] }
        : {}),
      ...((() => {
        const extra = parseStringMap(p.extra_headers, `${label}.extra_headers`);
        return extra ? { extra_headers: extra } : {};
      })()),
      default_limits: parseLimits(p.default_limits, `${label}.default_limits`),
      ...(p.keys_share_quota === true ? { keys_share_quota: true } : {}),
      models,
    };
  });

  const seen = new Set<string>();
  for (const p of providers) {
    if (seen.has(p.id)) throw new LimitsError(`duplicate provider id ${p.id}`);
    seen.add(p.id);
  }

  return {
    version: 1,
    ...normalizeUpdated(raw.updated),
    groups,
    providers,
  };
}

/**
 * YAML parses a bare `updated: 2026-12-20` as a Date, not a string. Accept both
 * spellings so a contributor writing a plain date is not silently discarded.
 */
function normalizeUpdated(value: unknown): { updated: string } | Record<string, never> {
  if (typeof value === "string" && value.trim() !== "") return { updated: value.trim() };
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return { updated: value.toISOString().slice(0, 10) };
  }
  return {};
}

type ProviderStatus = LimitsFile["providers"][number]["status"];

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new LimitsError(`${label} is required and must be a non-empty string`);
  }
  return value;
}

function parseStringMap(value: unknown, label: string): Record<string, string> | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new LimitsError(`${label} must be a mapping of header name -> value`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") throw new LimitsError(`${label}.${k} must be a string`);
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseLimits(value: unknown, label: string): ModelLimits {
  const out: ModelLimits = {};
  if (value === undefined || value === null) return out;
  if (typeof value !== "object") throw new LimitsError(`${label} must be a mapping`);

  for (const key of ["rpm", "rpd", "tpm", "tpd"] as const) {
    const n = (value as Record<string, unknown>)[key];
    if (n === undefined || n === null) continue;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
      throw new LimitsError(`${label}.${key} must be a non-negative number`);
    }
    out[key] = n;
  }
  return out;
}
