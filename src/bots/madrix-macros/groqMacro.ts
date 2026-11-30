import { getCompactMacrosPrompt } from "./prompt";
import { GROQ_MACROS_TOOLS, handleMacrosToolCall } from "./tools";
import { cleanReply } from "@/lib/formatReply";
import { callGroqGuarded } from "@/lib/groqGuard";

export interface ChatMessage {
  role: "user" | "model" | "assistant";
  text?: string;
  content?: string;
}

export interface GroqApiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
}

const DEFAULT_MODELS = [
  process.env.GROQ_MODEL_MACROS || "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
];

async function callGroqCompletion(
  model: string,
  apiKey: string,
  messages: GroqApiMessage[],
  tools?: typeof GROQ_MACROS_TOOLS,
  signal?: AbortSignal
): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
  return callGroqGuarded({
    model,
    apiKey,
    body: {
      messages,
      tools: tools && tools.length > 0 ? tools : undefined,
      temperature: 0.4,
      max_tokens: 2048,
    },
    signal,
  });
}

/**
 * Executes a chat completion for Macro-Chief using Groq models with automatic fallback.
 * Loads soul.md and reference databases as the system prompt.
 * Supports OpenAI-format function calling and cleans output formatting.
 */
export async function callGroqMacroChief(
  messages: ChatMessage[],
  overrideApiKey?: string,
  customModels?: string[],
  signal?: AbortSignal,
  _isOwner = false,
  dbContext?: string,
  userId?: string | null
): Promise<{ ok: boolean; status?: number; reply: string; responseTime: string; modelUsed?: string }> {
  const apiKey =
    overrideApiKey ||
    process.env.GROQ_API_KEY_MACROS ||
    process.env.GROQ_API_KEY;

  if (!apiKey) {
    return {
      ok: false,
      status: 401,
      reply: "GROQ_API_KEY_MACROS is missing in .env.",
      responseTime: "0ms",
    };
  }

  const start = performance.now();
  const modelsToTry = Array.from(new Set((customModels || DEFAULT_MODELS).filter(Boolean)));
  // Keep active open-chat context (last 12 messages) so follow-up meal edits & small talk work naturally
  const slicedMessages = messages.slice(-12);

  const recentText = slicedMessages.map((m) => m.text || m.content || "").join(" ");
  const basePrompt = getCompactMacrosPrompt(recentText);
  const systemPrompt = dbContext ? `${basePrompt}\n\n${dbContext}` : basePrompt;

  const conversationMessages: GroqApiMessage[] = [
    { role: "system", content: systemPrompt },
    ...slicedMessages.map((m) => ({
      role: (m.role === "model" || m.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: String(m.text || m.content || ""),
    })),
  ];

  let lastError = "All Groq model attempts failed for Macro-Chief.";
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

    const roundMessages: GroqApiMessage[] = [...conversationMessages];
    let failedThisModel = false;

    for (let step = 0; step < 6; step++) {
      if (signal?.aborted) break;

      const res = await callGroqCompletion(
        model,
        apiKey,
        roundMessages,
        GROQ_MACROS_TOOLS,
        signal
      );

      if (!res.ok) {
        lastError = res.error || `HTTP ${res.status}`;
        lastStatus = res.status;
        failedThisModel = true;
        break;
      }

      const message = res.data?.choices?.[0]?.message;
      if (!message) {
        failedThisModel = true;
        break;
      }

      if (message.tool_calls && message.tool_calls.length > 0) {
        roundMessages.push({
          role: "assistant",
          content: message.content ?? null,
          tool_calls: message.tool_calls,
        });

        for (const tc of message.tool_calls) {
          let toolArgs: Record<string, unknown> = {};
          try {
            toolArgs = JSON.parse(tc.function.arguments || "{}");
          } catch {
            // ignore malformed JSON args
          }
          const toolResult = await handleMacrosToolCall(tc.function.name, toolArgs, userId);
          roundMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.function.name,
            content: JSON.stringify(toolResult),
          });
        }
        continue;
      }

      const rawText = message.content || "";
      const cleaned = cleanReply(rawText);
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
      break;
    }

    if (failedThisModel && signal?.aborted) break;
  }

  const elapsed = Math.round(performance.now() - start);
  return {
    ok: false,
    status: lastStatus,
    reply: `Groq Macro-Chief service error: ${lastError || "Empty response from all Groq models"}`,
    responseTime: elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`,
  };
}
