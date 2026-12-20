import { describe, expect, it } from "vitest";
import { adapterFor } from "../src/providers/index.ts";
import { geminiToOpenAI } from "../src/providers/gemini-translate.ts";
import { Registry } from "../src/limits.ts";
import { LIMITS_PATH } from "./helpers.ts";

const registry = Registry.load(LIMITS_PATH);
const req = {
  model: "ignored",
  messages: [
    { role: "system", content: "be terse" },
    { role: "user", content: "2+2?" },
  ],
  stream: false,
  temperature: 0.5,
  max_tokens: 64,
  extra: { response_format: { type: "json_object" } },
};

describe("openai adapter", () => {
  const adapter = adapterFor("openai");

  it("posts to {base_url}/chat/completions with a bearer token", () => {
    const groq = registry.provider("groq")!;
    const call = adapter.buildRequest(groq, "gpt-oss-20b", "gsk_abc", req);

    expect(call.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(call.method).toBe("POST");
    expect(call.headers.authorization).toBe("Bearer gsk_abc");
    expect(call.headers["content-type"]).toBe("application/json");

    const body = JSON.parse(call.body);
    expect(body.model).toBe("gpt-oss-20b");
    expect(body.messages).toHaveLength(2);
    expect(body.temperature).toBe(0.5);
    expect(body.max_tokens).toBe(64);
    // Unknown client fields pass through untouched.
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.stream).toBeUndefined();
  });

  it("builds Cerebras' endpoint from a base that already carries /v1", () => {
    const cerebras = registry.provider("cerebras")!;
    const call = adapter.buildRequest(cerebras, "llama-3.1b", "key", req);
    expect(call.url).toBe("https://api.cerebras.ai/v1/chat/completions");
  });

  it("sends the provider's extra headers", () => {
    const openrouter = registry.provider("openrouter")!;
    const call = adapter.buildRequest(openrouter, "z-ai/glm-5.3:free", "k", req);
    expect(call.headers["x-title"]).toBe("openllmrouter");
    expect(call.headers["x-referer"]).toBeTruthy();
  });

  it("omits authorization when the provider needs no key", () => {
    const call = adapter.buildRequest(registry.provider("groq")!, "gpt-oss-20b", undefined, req);
    expect(call.headers.authorization).toBeUndefined();
  });

  it("sets stream upstream when the client asked for it", () => {
    const call = adapter.buildRequest(registry.provider("groq")!, "gpt-oss-20b", "k", {
      ...req,
      stream: true,
    });
    expect(JSON.parse(call.body).stream).toBe(true);
  });
});

describe("gemini adapter", () => {
  const adapter = adapterFor("gemini");
  const google = { ...registry.provider("google")!, style: "gemini" as const };

  it("addresses the model in the path and the key in the query", () => {
    const call = adapter.buildRequest(google, "gemini-2.5-flash", "ai_key", req);
    const url = new URL(call.url);

    expect(url.host).toBe("generativelanguage.googleapis.com");
    expect(url.pathname).toBe("/v1beta/models/gemini-2.5-flash:generateContent");
    expect(url.searchParams.get("key")).toBe("ai_key");
    expect(call.headers.authorization).toBeUndefined();
  });

  it("translates messages to contents and pulls out systemInstruction", () => {
    const body = JSON.parse(adapter.buildRequest(google, "gemini-2.5-flash", "k", req).body);

    expect(body.systemInstruction.parts[0].text).toBe("be terse");
    expect(body.contents).toHaveLength(1);
    expect(body.contents[0].role).toBe("user");
    expect(body.contents[0].parts[0].text).toBe("2+2?");
    expect(body.generationConfig.temperature).toBe(0.5);
    expect(body.generationConfig.maxOutputTokens).toBe(64);
  });

  it("maps assistant turns to the model role", () => {
    const body = JSON.parse(
      adapter.buildRequest(
        google,
        "gemini-2.5-flash",
        "k",
        {
          ...req,
          messages: [
            { role: "user", content: "hello" },
            { role: "assistant", content: "hi" },
            { role: "user", content: "again" },
          ],
        },
      ).body,
    );
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(["user", "model", "user"]);
  });
});

describe("gemini response translation", () => {
  const google = registry.provider("google")!;

  it("rewrites a generateContent body as an OpenAI chat completion", () => {
    const out = geminiToOpenAI(google, "gemini-2.5-flash", {
      candidates: [{ content: { parts: [{ text: "four" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 3, totalTokenCount: 14 },
    }) as Record<string, unknown>;

    expect(out.object).toBe("chat.completion");
    const choices = out.choices as Record<string, unknown>[];
    expect(choices.length).toBe(1);
    const choice = choices[0]!;
    expect((choice.message as Record<string, unknown>).role).toBe("assistant");
    expect((choice.message as Record<string, unknown>).content).toBe("four");
    expect(choice.finish_reason).toBe("stop");
    expect((out.usage as Record<string, number>).total_tokens).toBe(14);
  });

  it("maps Google's finish reasons onto OpenAI's", () => {
    const finish = (reason: string) =>
      ((
        geminiToOpenAI(google, "m", {
          candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: reason }],
        }) as Record<string, unknown>
      ).choices as Record<string, unknown>[])[0]!.finish_reason;

    expect(finish("MAX_TOKENS")).toBe("length");
    expect(finish("SAFETY")).toBe("content_filter");
  });

  it("returns an empty completion rather than throwing on a malformed body", () => {
    const out = geminiToOpenAI(google, "m", {}) as Record<string, unknown>;
    const choices = out.choices as Record<string, unknown>[];
    expect(choices.length).toBe(1);
    expect((choices[0]!.message as Record<string, unknown>).content).toBe("");
  });
});
