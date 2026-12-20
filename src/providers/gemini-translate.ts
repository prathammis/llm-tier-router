/**
 * Translate Google's native generateContent response into the OpenAI
 * chat-completion shape, so clients never learn they talked to Google.
 */
import type { ProviderEntry } from "../types.ts";

export function geminiToOpenAI(provider: ProviderEntry, modelId: string, json: unknown): unknown {
  const g = (json ?? {}) as Record<string, unknown>;
  const candidates = Array.isArray(g.candidates) ? g.candidates : [];
  const first = candidates[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts) ? (content.parts as unknown[]) : [];
  const text = parts
    .map((p) => (typeof p === "object" && p !== null ? ((p as Record<string, unknown>).text as string) ?? "" : ""))
    .join("");

  const usage = g.usageMetadata as Record<string, unknown> | undefined;

  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: `${provider.id}/${modelId}`,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: finishReason(first?.finishReason),
      },
    ],
    usage: {
      prompt_tokens: numberOr(usage?.promptTokenCount, 0),
      completion_tokens: numberOr(usage?.candidatesTokenCount, 0),
      total_tokens: numberOr(usage?.totalTokenCount, 0),
    },
  };
}

function finishReason(value: unknown): string {
  switch (value) {
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
      return "content_filter";
    case "STOP":
    default:
      return "stop";
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
