/**
 * Provider adapters.
 *
 * The whole point of this directory: adding a provider should be YAML, not
 * code. Almost every free tier already speaks OpenAI, so the `openai` adapter
 * covers Groq, OpenRouter, Cerebras, Mistral and GitHub Models with zero
 * per-provider logic. The `gemini` adapter exists because Google's native
 * endpoint does not, and because it proves the boundary is real.
 */
import type { ChatRequest, ProviderEntry, ProviderStyle } from "../types.ts";

export interface UpstreamCall {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  /** Serialised request body. */
  body: string;
}

export interface Adapter {
  style: ProviderStyle;
  buildRequest(
    provider: ProviderEntry,
    modelId: string,
    apiKey: string | undefined,
    req: ChatRequest,
  ): UpstreamCall;
}

/** Body we actually send upstream: the client's fields, with our model id. */
function upstreamBody(req: ChatRequest, modelId: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    ...req.extra,
    model: modelId,
    messages: req.messages,
  };
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.stop !== undefined) body.stop = req.stop;
  if (req.stream) body.stream = true;
  return body;
}

const openaiAdapter: Adapter = {
  style: "openai",
  buildRequest(provider, modelId, apiKey, req) {
    return {
      method: "POST",
      // The registry stores the base *without* the operation, so Cerebras needs
      // base_url "https://api.cerebras.ai/v1" to yield .../v1/chat/completions.
      url: `${provider.base_url}/chat/completions`,
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...provider.extra_headers,
      },
      body: JSON.stringify(upstreamBody(req, modelId)),
    };
  },
};

/**
 * Google's native shape: contents[] instead of messages[], role "user"/"model"
 * instead of "user"/"assistant", systemInstruction instead of a system message,
 * and maxOutputTokens instead of max_tokens. Auth goes in the query string.
 */
const geminiAdapter: Adapter = {
  style: "gemini",
  buildRequest(provider, modelId, apiKey, req) {
    const systemParts: string[] = [];
    const contents: { role: "user" | "model"; parts: { text: string }[] }[] = [];

    for (const m of req.messages) {
      const text = textOf(m.content);
      if (m.role === "system") {
        systemParts.push(text);
        continue;
      }
      contents.push({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text }],
      });
    }

    const generationConfig: Record<string, unknown> = {};
    if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
    if (req.max_tokens !== undefined) generationConfig.maxOutputTokens = req.max_tokens;
    if (req.top_p !== undefined) generationConfig.topP = req.top_p;
    if (req.stop !== undefined) {
      generationConfig.stopSequences = Array.isArray(req.stop) ? req.stop : [req.stop];
    }

    const payload: Record<string, unknown> = { contents };
    if (systemParts.length > 0) {
      payload.systemInstruction = { parts: [{ text: systemParts.join("\n") }] };
    }
    if (Object.keys(generationConfig).length > 0) payload.generationConfig = generationConfig;

    // A provider entry may carry the OpenAI-compatible base
    // (".../v1beta/openai"). The native endpoint lives one level up, so strip
    // it rather than producing ".../v1beta/openai/models/x:generateContent".
    const nativeBase = provider.base_url.replace(/\/openai\/?$/, "");
    const url = new URL(`${nativeBase}/models/${encodeURIComponent(modelId)}:generateContent`);
    if (apiKey) url.searchParams.set("key", apiKey);

    return {
      method: "POST",
      url: url.toString(),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    };
  },
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (typeof part === "object" && part !== null) {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          if (p.type === "text" && typeof p.text === "string") return p.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

const ADAPTERS: Record<ProviderStyle, Adapter> = {
  openai: openaiAdapter,
  gemini: geminiAdapter,
};

export function adapterFor(style: ProviderStyle): Adapter {
  const adapter = ADAPTERS[style];
  if (!adapter) throw new Error(`no adapter for style "${style}"`);
  return adapter;
}

export { textOf };
