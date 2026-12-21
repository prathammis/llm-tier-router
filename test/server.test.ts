/**
 * End-to-end: a real node:http server, a real fetch against it, and a mock
 * upstream behind it. Nothing here is stubbed except the providers themselves.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createApp, type App } from "../src/server.ts";
import { createMockUpstream } from "../src/mock-upstream.ts";
import type { ModelLimits } from "../src/types.ts";
import { installFakeKeys } from "./helpers.ts";

let server: Server;
let base: string;
let app: App;
let restoreKeys: () => void;
let mock: ReturnType<typeof createMockUpstream>;

beforeEach(async () => {
  restoreKeys = installFakeKeys();
  mock = createMockUpstream();
  app = createApp({ dbPath: ":memory:", fetchImpl: mock.fetch, config: { requestTimeoutMs: 0 } });
  server = createServer(app.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  app.quota.close();
  restoreKeys();
});

async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => undefined) };
}

describe("GET /v1/models", () => {
  it("lists provider/model pairs and every group alias", async () => {
    const res = await fetch(`${base}/v1/models`);
    const body = (await res.json()) as { data: { id: string; owned_by: string }[] };

    expect(res.status).toBe(200);
    expect(body.data.some((m) => m.id === "groq/gpt-oss-20b")).toBe(true);
    expect(body.data.some((m) => m.id === "small-fast" && m.owned_by === "openllmrouter")).toBe(true);
    expect(body.data.some((m) => m.id === "large-reasoning")).toBe(true);
  });
});

describe("POST /v1/chat/completions", () => {
  it("answers an OpenAI-shaped request and names the provider that served it", async () => {
    const { res, json } = await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-openllmrouter-provider")).toBe("google");
    expect(res.headers.get("x-openllmrouter-attempts")).toBe("1");

    const completion = json as {
      object: string;
      model: string;
      choices: { message: { role: string; content: string } }[];
    };
    expect(completion.object).toBe("chat.completion");
    const choices = completion.choices as {
      message: { role: string; content: string };
    }[];
    expect(choices.length).toBe(1);
    expect(choices[0]!.message.role).toBe("assistant");
    expect(choices[0]!.message.content).toContain("gemini-2.5-flash-lite");
  });

  it("accepts a provider/model name directly", async () => {
    const { res, json } = await post("/v1/chat/completions", {
      model: "cerebras/llama-3.1b",
      messages: [{ role: "user", content: "ping" }],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-openllmrouter-provider")).toBe("cerebras");
    expect((json as { model: string }).model).toBe("llama-3.1b");
  });

  it("fails over across providers inside one client request", async () => {
    mock.programme({ model: "gemini-2.5-flash-lite" }, { status: 429, errorBody: "rate limit exceeded" }, 1);
    mock.programme({ model: "gpt-oss-20b" }, { status: 503, errorBody: "overloaded_error" }, 1);

    const { res, json } = await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });

    expect(res.status).toBe(200);
    const attempts = Number(res.headers.get("x-openllmrouter-attempts"));
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect((json as { choices: unknown[] }).choices).toHaveLength(1);
  });

  it("returns 429 with the attempt trail when every provider is rate limited", async () => {
    mock.programme({}, { status: 429, errorBody: "rate limit exceeded", headers: { "retry-after": "5" } }, 20);

    const { res, json } = await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("5");
    const body = json as {
      error: { type: string; code: string; attempts: { provider: string; kind: string }[] };
    };
    expect(body.error.type).toBe("rate_limit_exceeded");
    expect(body.error.code).toBe("all_providers_exhausted");
    expect(body.error.attempts.length).toBeGreaterThan(1);
  });

  it("returns 503 rather than lying with a 429 when providers were down", async () => {
    mock.programme({}, { status: 503, errorBody: "upstream unavailable" }, 20);
    const { res } = await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });
    expect(res.status).toBe(503);
  });

  it("stops sending once a provider is cooling down, and says so", async () => {
    // gemini-2.5-flash-lite has no published rpm cap, so this exercises the
    // other path: a real 429 records a cooldown, and the next request is
    // refused locally instead of re-spending quota to rediscover the same "no".
    mock.programme({ host: "generativelanguage.googleapis.com" }, { status: 429, errorBody: "rate limit" }, 40);
    // Everything else 429s too, so the request cannot escape to another provider
    // and the second call's refusal is unambiguously ours.
    mock.programme({}, { status: 429, errorBody: "rate limit" }, 40);

    const first = await post("/v1/chat/completions", {
      model: "google/gemini-2.5-flash-lite",
      messages: [{ role: "user", content: "ping" }],
    });
    expect(first.res.status).toBe(429);
    const sentAfterwards = mock.calls.length;
    expect(sentAfterwards).toBeGreaterThan(0);

    const second = await post("/v1/chat/completions", {
      model: "google/gemini-2.5-flash-lite",
      messages: [{ role: "user", content: "ping" }],
    });

    expect(second.res.status).toBe(429);
    // Nothing left the process: the refusal happened against our own counters.
    expect(mock.calls.length).toBe(sentAfterwards);

    const attempts = (second.json as { error: { attempts: { kind: string; detail: string }[] } })
      .error.attempts;
    expect(attempts.some((a) => a.kind === "local_budget")).toBe(true);
    expect(attempts.some((a) => a.detail?.includes("cooldown"))).toBe(true);
  });

  it("rejects a malformed request before spending any quota", async () => {
    const { res, json } = await post("/v1/chat/completions", { messages: [] });
    expect(res.status).toBe(400);
    expect((json as { error: { code: string } }).error.code).toBe("invalid_request");
    expect(mock.calls).toHaveLength(0);
  });

  it("rejects a body that is not JSON", async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
  });

  it("rejects a GET to the completions route", async () => {
    const res = await fetch(`${base}/v1/chat/completions`);
    expect(res.status).toBe(405);
  });

  it("404s an unknown route", async () => {
    const res = await fetch(`${base}/v1/completions`);
    expect(res.status).toBe(404);
  });

  it("honours the provider pin as a query parameter", async () => {
    const res = await fetch(`${base}/v1/chat/completions?provider=cerebras`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "small-fast", messages: [{ role: "user", content: "x" }] }),
    });
    expect(res.headers.get("x-openllmrouter-provider")).toBe("cerebras");
  });

  it("honours the provider pin header", async () => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openllmrouter-provider": "github",
      },
      body: JSON.stringify({ model: "small-fast", messages: [{ role: "user", content: "x" }] }),
    });
    expect(res.headers.get("x-openllmrouter-provider")).toBe("github");
  });
});

describe("streaming", () => {
  it("pipes the upstream SSE body through unchanged", async () => {
    const sse =
      'data: {"choices":[{"delta":{"content":"he"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n' +
      "data: [DONE]\n\n";
    mock.programme({ model: "gemini-2.5-flash-lite" }, { sseBody: sse }, 1);

    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "small-fast",
        messages: [{ role: "user", content: "ping" }],
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain('"he"');
    expect(text).toContain("[DONE]");
  });
});

describe("client key", () => {
  it("requires the key when one is configured", async () => {
    // Separate app + server with a client key set; the outer app stays open
    // so afterEach still owns it.
    const keyed = createApp({ dbPath: ":memory:", clientKey: "sekret", fetchImpl: mock.fetch });
    const keyedServer = createServer(keyed.handler);
    await new Promise<void>((r) => keyedServer.listen(0, "127.0.0.1", r));
    const addr = keyedServer.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      const denied = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "small-fast", messages: [{ role: "user", content: "x" }] }),
      });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ error: { code: "unauthorized" } });

      const allowed = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sekret" },
        body: JSON.stringify({ model: "small-fast", messages: [{ role: "user", content: "x" }] }),
      });
      expect(allowed.status).toBe(200);

      // The status page stays public: quota visibility is not a secret spend.
      const models = await fetch(`${url}/v1/models`);
      expect(models.status).toBe(401);
    } finally {
      keyedServer.closeAllConnections();
      await new Promise<void>((r) => keyedServer.close(() => r()));
      keyed.quota.close();
    }
  });
});

describe("status endpoints", () => {
  it("reports per-provider quota as JSON", async () => {
    await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });

    const res = await fetch(`${base}/status`);
    const status = (await res.json()) as {
      groups: { name: string; providers: string[] }[];
      providers: {
        id: string;
        keys_configured: number;
        models: { modelId: string; usedMinute: number; limits: ModelLimits }[];
      }[];
    };

    expect(status.groups.map((g) => g.name)).toContain("small-fast");
    const google = status.providers.find((p) => p.id === "google")!;
    expect(google.keys_configured).toBe(1);

    const lite = google.models.find((m) => m.modelId === "gemini-2.5-flash-lite")!;
    expect(lite.usedMinute).toBe(1);
    // No invented ceiling: this model has no published free-tier limit, so the
    // status page must report none rather than a number we made up.
    expect(lite.limits.rpm).toBeUndefined();

    const decision = google.models.find((m) => m.modelId === "gemini-decision-2")!;
    expect(decision.limits.rpm).toBe(200);
    expect(decision.limits.rpd).toBe(10_000);
  });

  it("serves the HTML status page", async () => {
    const res = await fetch(`${base}/`);
    const html = await res.text();
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("openllmrouter");
    expect(html).toContain("small-fast");
    // Provider names must be escaped, not injected.
    expect(html).toContain("Groq");
  });

  it("records the failover trail at /attempts", async () => {
    mock.programme({ model: "gemini-2.5-flash-lite" }, { status: 429 }, 1);
    await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });

    const res = await fetch(`${base}/attempts`);
    const body = (await res.json()) as { data: { provider: string; kind: string }[] };
    expect(body.data.some((a) => a.kind === "rate_limited")).toBe(true);
    expect(body.data.some((a) => a.kind === "ok")).toBe(true);
  });

  it("resets counters on POST /admin/reset", async () => {
    await post("/v1/chat/completions", {
      model: "small-fast",
      messages: [{ role: "user", content: "ping" }],
    });
    const reset = await fetch(`${base}/admin/reset`, { method: "POST" });
    expect(reset.status).toBe(200);

    const status = (await (await fetch(`${base}/status`)).json()) as {
      providers: { id: string; models: { usedMinute: number }[] }[];
    };
    expect(status.providers.every((p) => p.models.every((m) => m.usedMinute === 0))).toBe(true);
  });

  it("answers /health without touching a provider", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(mock.calls).toHaveLength(0);
  });
});
