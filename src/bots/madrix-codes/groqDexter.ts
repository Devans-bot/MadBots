import { getCodesPrompt } from "./prompt";
import { cleanReply } from "@/lib/formatReply";
import { callGroqGuarded } from "@/lib/groqGuard";

export interface ChatMessage {
  role: "user" | "model" | "assistant";
  text?: string;
  content?: string;
}

const DEFAULT_MODELS = [
  process.env.GROQ_MODEL_DEXTER || "openai/gpt-oss-20b",
  "qwen/qwen3.8-27b",
];

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Executes a chat completion for Dexter Codes using Groq models with automatic fallback.
 * Loads soul.md as the system prompt.
 */
export async function callGroqDexter(
  messages: ChatMessage[],
  overrideApiKey?: string,
  customModels?: string[],
  signal?: AbortSignal
): Promise<{ ok: boolean; status?: number; reply: string; responseTime: string; modelUsed?: string }> {
  const apiKey =
    overrideApiKey ||
    process.env.GROQ_API_KEY_DEXTER ||
    process.env.GROQ_API_KEY;

  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      reply: "GROQ_API_KEY_DEXTER is missing in .env.",
      responseTime: "0ms",
    };
  }

  const start = performance.now();
  const modelsToTry = Array.from(new Set((customModels || DEFAULT_MODELS).filter(Boolean)));
  // Loads soul.md for Dexter Codes
  const systemPrompt = getCodesPrompt();

  const conversationMessages = [
    { role: "system", content: systemPrompt },
    ...messages.slice(-6).map((m) => ({
      role: (m.role === "model" || m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: String(m.text || m.content || ""),
    })),
  ];

  let lastError = "All Groq model attempts failed for Dexter Codes.";
  let lastStatus = 500;

  for (const model of modelsToTry) {
    if (signal?.aborted) {
      return {
        ok: false,
        status: 408,
        reply: "Groq request timed out.",
        responseTime: `${Math.round(performance.now() - start)}ms`,
      };
    }

    const gRes = await callGroqGuarded({
      model,
      apiKey,
      body: {
        messages: conversationMessages,
        temperature: 0.5,
      },
      signal,
    });

    if (!gRes.ok) {
      lastStatus = gRes.status;
      lastError = gRes.error || `HTTP ${gRes.status}`;
      if (signal?.aborted) break;
      continue;
    }

    const content = gRes.data?.choices?.[0]?.message?.content;
    if (content) {
      const cleaned = cleanReply(content);
      if (cleaned.trim()) {
        const elapsed = Math.round(performance.now() - start);
        const responseTime = elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`;
        return {
          ok: true,
          status: 200,
          reply: cleaned,
          responseTime,
          modelUsed: model,
        };
      }
    }
  }

  const elapsed = Math.round(performance.now() - start);
  return {
    ok: false,
    status: lastStatus,
    reply: `Groq Dexter service error: ${lastError}`,
    responseTime: elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`,
  };
}
