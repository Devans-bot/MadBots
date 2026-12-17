import { getCompactMacrosPrompt } from "./prompt";
import { GROQ_MACROS_TOOLS, handleMacrosToolCall } from "./tools";
import { cleanReply } from "@/lib/formatReply";
import { callGroqGuarded } from "@/lib/groqGuard";
import { generateWithFallback } from "@/lib/gemini";
import { validateLlmResult, type LlmResult } from "@/lib/macroOps/types";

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

export type MacroOpsCallResult = {
  ok: boolean;
  result?: LlmResult;
  error?: string;
  modelUsed?: string;
  responseTime: string;
};

function referencedFoodIds(result: LlmResult): string[] {
  const ids: string[] = [];
  for (const op of result.ops) {
    if (op.op === "add" && "food_id" in op) ids.push(op.food_id);
    if (op.op === "update_food" || op.op === "delete_food") ids.push(op.food_id);
  }
  return ids;
}

function parseOpsJson(raw: string, validFoodIds?: Set<string>): { ok: true; result: LlmResult } | { ok: false; error: string } {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return { ok: false, error: "No JSON object in model output" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return { ok: false, error: "Invalid JSON from model" };
  }
  const v = validateLlmResult(parsed);
  if (!v.ok) return { ok: false, error: v.error };
  if (validFoodIds) {
    const unknown = referencedFoodIds(v.data).find((id) => !validFoodIds.has(id));
    if (unknown) return { ok: false, error: `Unknown food_id ${unknown}` };
  }
  return { ok: true, result: v.data };
}

/**
 * Single LLM call for ops mode: no tools, no loop, no chat history.
 * Order: gpt-oss-20b -> gpt-oss-120b (invalid JSON / unknown id) -> Gemini flash-lite.
 */
export async function callGroqMacroOps(params: {
  systemPrompt: string;
  userMessage: string;
  validFoodIds?: Set<string>;
  overrideApiKey?: string;
  geminiKey?: string;
  geminiModel?: string;
  signal?: AbortSignal;
}): Promise<MacroOpsCallResult> {
  const { systemPrompt, userMessage, validFoodIds, signal } = params;
  const start = performance.now();
  const fmt = () => {
    const ms = Math.round(performance.now() - start);
    return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
  };

  const apiKey = params.overrideApiKey || process.env.GROQ_API_KEY_MACROS || process.env.GROQ_API_KEY;
  let lastError = "All models failed";

  if (apiKey) {
    for (const model of ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]) {
      if (signal?.aborted) return { ok: false, error: "Request timed out.", responseTime: fmt() };
      const res = await callGroqGuarded({
        model,
        apiKey,
        body: {
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userMessage },
          ],
          response_format: { type: "json_object" },
          temperature: 0,
          max_tokens: 400,
          include_reasoning: false,
          reasoning_effort: "low",
        },
        signal,
      });
      if (!res.ok) {
        lastError = res.error || `HTTP ${res.status}`;
        continue;
      }
      if (process.env.NODE_ENV !== "production") {
        const u = res.data?.usage as
          | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
          | undefined;
        console.log(
          `[MacroOps] model=${model} prompt=${u?.prompt_tokens ?? "?"} completion=${u?.completion_tokens ?? "?"} total=${u?.total_tokens ?? "?"}`
        );
      }
      const raw = String(res.data?.choices?.[0]?.message?.content || "");
      const parsed = parseOpsJson(raw, validFoodIds);
      if (parsed.ok) return { ok: true, result: parsed.result, modelUsed: model, responseTime: fmt() };
      lastError = parsed.error;
    }
  }

  if (params.geminiKey && !signal?.aborted) {
    const model = params.geminiModel || "gemini-3.5-flash-lite";
    const g = await generateWithFallback(
      [model],
      params.geminiKey,
      {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userMessage }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: 400 },
      },
      1,
      signal
    );
    if (g.ok) {
      const candidates = g.data.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string }> } }>
        | undefined;
      const raw = candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      const parsed = parseOpsJson(raw, validFoodIds);
      if (parsed.ok) return { ok: true, result: parsed.result, modelUsed: model, responseTime: fmt() };
      lastError = parsed.error;
    } else {
      lastError = g.message;
    }
  }

  return { ok: false, error: lastError, responseTime: fmt() };
}
