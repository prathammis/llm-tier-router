/**
 * Mock upstream: a stand-in provider you can make fail on demand.
 *
 * Free-tier failover is awkward to demonstrate honestly — you cannot ask Groq
 * to return a 429 at exactly the moment you want to show it. So the tests and
 * the keyless demo use this instead, and they exercise the identical code path:
 * a real Response with real status codes and real rate-limit headers.
 */
import type { FetchLike } from "./router.ts";

export interface MockBehaviour {
  /** HTTP status to return. Default 200. */
  status?: number;
  /** Body to return when status >= 400. */
  errorBody?: string;
  /** Raw rate-limit headers to attach. */
  headers?: Record<string, string>;
  /** Artificial latency, ms. */
  latencyMs?: number;
  /** Refuse to connect at all, to exercise the network-error path. */
  throwNetwork?: boolean;
  /** Custom success body, e.g. Google's native generateContent shape. */
  successBody?: unknown;
  /** Raw SSE body, to exercise the streaming path. */
  sseBody?: string;
}

export interface MockCall {
  url: string;
  /** Provider as seen in the URL path, e.g. "api.groq.com". */
  host: string;
  model: string;
  /** How many times this (host, model) pair has been called. 1-indexed. */
  nth: number;
  authorization?: string;
}

export interface MockUpstream {
  fetch: FetchLike;
  calls: MockCall[];
  /** Behaviour applied to the next `times` calls matching this matcher. */
  programme(matcher: Matcher, behaviour: MockBehaviour, times?: number): void;
  /** Hosts this mock has been asked to serve, in call order. */
  hostsSeen(): string[];
  reset(): void;
}

/** Match a call by provider host, upstream model id, and/or the key used. */
export interface Matcher {
  host?: string | RegExp;
  model?: string | RegExp;
  /** Match on the Authorization header, to test per-key behaviour. */
  authorization?: string | RegExp;
}

const DEFAULT_HEADERS = {
  "x-ratelimit-limit-requests": "14400",
  "x-ratelimit-remaining-requests": "14399",
  "x-ratelimit-reset-requests": "1d",
  "x-ratelimit-limit-tokens": "8000",
  "x-ratelimit-remaining-tokens": "7900",
  "x-ratelimit-reset-tokens": "1m",
};

export function createMockUpstream(defaults: MockBehaviour = {}): MockUpstream {
  const programmes: { matcher: Matcher; behaviour: MockBehaviour; remaining: number }[] = [];
  const counts = new Map<string, number>();
  const calls: MockCall[] = [];

  const upstream: MockUpstream = {
    calls,
    programme(matcher, behaviour, times = 1) {
      programmes.push({ matcher, behaviour, remaining: times });
    },
    hostsSeen() {
      return calls.map((c) => c.host);
    },
    reset() {
      programmes.length = 0;
      counts.clear();
      calls.length = 0;
    },
    async fetch(url, init) {
      let host = "unknown";
      try {
        host = new URL(url).host;
      } catch {
        /* keep "unknown" */
      }

      let model = "unknown";
      try {
        const body = JSON.parse(init.body) as { model?: string };
        model = body.model ?? "unknown";
      } catch {
        /* fall through to the URL */
      }
      if (model === "unknown") {
        // Google puts the model in the path: .../models/gemini-2.5-flash:generateContent?key=...
        const inUrl = /\/models\/([^:?]+)[?::]/.exec(url);
        model = inUrl?.[1] ?? "unknown";
      }

      const pair = `${host}|${model}`;
      const nth = (counts.get(pair) ?? 0) + 1;
      counts.set(pair, nth);

      const call: MockCall = {
        url,
        host,
        model,
        nth,
        authorization: init.headers["authorization"],
      };
      calls.push(call);

      // First programmed entry that matches this call wins.
      let behaviour: MockBehaviour = { ...defaults };
      for (const entry of programmes) {
        if (!matches(entry.matcher, host, model, init.headers["authorization"])) continue;
        behaviour = { ...defaults, ...entry.behaviour };
        entry.remaining -= 1;
        if (entry.remaining <= 0) programmes.splice(programmes.indexOf(entry), 1);
        break;
      }

      if (behaviour.throwNetwork) {
        throw new Error(`mock network failure for ${host}/${model}`);
      }
      if (behaviour.latencyMs) await sleep(behaviour.latencyMs);

      const status = behaviour.status ?? 200;
      const headers = new Headers(behaviour.headers ?? DEFAULT_HEADERS);

      if (status >= 400) {
        headers.set("content-type", "application/json");
        return new Response(
          behaviour.errorBody ?? JSON.stringify({ error: { message: `mock ${status}` } }),
          { status, headers },
        );
      }

      if (behaviour.sseBody !== undefined) {
        headers.set("content-type", "text/event-stream");
        return new Response(behaviour.sseBody, { status, headers });
      }

      headers.set("content-type", "application/json");
      if (behaviour.successBody !== undefined) {
        return new Response(JSON.stringify(behaviour.successBody), { status, headers });
      }

      return new Response(
        JSON.stringify({
          id: `chatcmpl-mock-${nth}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: `mock answer from ${host} / ${model} (call ${nth})`,
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
        }),
        { status, headers },
      );
    },
  };

  return upstream;
}

function matches(
  matcher: Matcher,
  host: string,
  model: string,
  authorization: string | undefined,
): boolean {
  if (matcher.host !== undefined && !test(matcher.host, host)) return false;
  if (matcher.model !== undefined && !test(matcher.model, model)) return false;
  if (matcher.authorization !== undefined) {
    if (!test(matcher.authorization, authorization ?? "")) return false;
  }
  return true;
}

function test(pattern: string | RegExp, value: string): boolean {
  return pattern instanceof RegExp ? pattern.test(value) : value === pattern;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
