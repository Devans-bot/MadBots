import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/groqGuard", () => ({
  callGroqGuarded: vi.fn(),
}));

vi.mock("@/lib/gemini", () => ({
  generateWithFallback: vi.fn(),
}));

vi.mock("@/lib/calculateMacros", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/calculateMacros")>();
  return {
    ...actual,
    parseMealLogDeterministic: vi.fn(actual.parseMealLogDeterministic),
    loadDatabases: vi.fn(async () => new Map()),
  };
});

vi.mock("@/lib/macroOps/runOps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/macroOps/runOps")>();
  return {
    ...actual,
    runMacroOpsPipeline: vi.fn(actual.runMacroOpsPipeline),
  };
});

import { callGroqGuarded } from "@/lib/groqGuard";
import { generateWithFallback } from "@/lib/gemini";
import { parseMealLogDeterministic } from "@/lib/calculateMacros";
import { runMacroOpsPipeline } from "@/lib/macroOps/runOps";
import { callGroqMacroOps, getOpsModelChain } from "@/bots/madrix-macros/groqMacro";
import { runLLMPipeline } from "@/lib/LLMpipline";

describe("ops model chain & legacy bypass", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...savedEnv };
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("builds default Groq -> optional smart Gemini -> flash-lite model chain", () => {
    delete process.env.MACROS_OPS_MODELS_GROQ;
    delete process.env.MACROS_OPS_GEMINI_SMART_MODEL;
    delete process.env.MACROS_OPS_GEMINI_MODEL;

    expect(getOpsModelChain()).toEqual([
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "groq", model: "qwen/qwen3.8-27b" },
      { provider: "groq", model: "openai/gpt-oss-20b" },
      { provider: "gemini", model: "gemini-3.5-flash-lite" },
    ]);

    process.env.MACROS_OPS_GEMINI_SMART_MODEL = "gemini-4-hydrogen";
    expect(getOpsModelChain().map((s) => s.model)).toEqual([
      "openai/gpt-oss-120b",
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-20b",
      "gemini-4-hydrogen",
      "gemini-3.5-flash-lite",
    ]);
  });

  it("falls through invalid JSON and truncation on Groq models to Gemini fallback", async () => {
    delete process.env.MACROS_OPS_MODELS_GROQ;
    delete process.env.MACROS_OPS_GEMINI_SMART_MODEL;
    process.env.GROQ_API_KEY_MACROS = "test-groq-key";

    // Model 1 (gpt-oss-120b): invalid JSON
    // Model 2 (qwen3.8-27b): truncated (finish_reason === "length")
    // Model 3 (gpt-oss-20b): 429 error
    vi.mocked(callGroqGuarded)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { choices: [{ finish_reason: "stop", message: { content: "not json" } }] },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { choices: [{ finish_reason: "length", message: { content: '{"intent":"meal"' } }] },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        error: "Rate limited",
      });

    // Gemini fallback succeeds
    vi.mocked(generateWithFallback).mockResolvedValueOnce({
      ok: true,
      data: {
        usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 120 },
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    intent: "meal",
                    greeting: "Got you bro",
                    ops: [{ op: "add", food_id: "f1", qty: 100, unit: "g", src: "100gm oats" }],
                    assumptions: [],
                    reply: "",
                  }),
                },
              ],
            },
          },
        ],
      },
    });

    const res = await callGroqMacroOps({
      systemPrompt: "rules",
      userMessage: "100gm oats",
      validFoodIds: new Set(["f1"]),
      geminiKey: "test-gemini-key",
    });

    expect(callGroqGuarded).toHaveBeenCalledTimes(3);
    expect(vi.mocked(callGroqGuarded).mock.calls[0][0].model).toBe("openai/gpt-oss-120b");
    expect(vi.mocked(callGroqGuarded).mock.calls[0][0].body.max_tokens).toBe(1500);
    expect(vi.mocked(callGroqGuarded).mock.calls[0][0].body.reasoning_effort).toBe("low");
    expect(vi.mocked(callGroqGuarded).mock.calls[1][0].model).toBe("qwen/qwen3.8-27b");
    expect(vi.mocked(callGroqGuarded).mock.calls[2][0].model).toBe("openai/gpt-oss-20b");
    expect(generateWithFallback).toHaveBeenCalledTimes(1);

    expect(res.ok).toBe(true);
    expect(res.modelUsed).toBe("gemini-3.5-flash-lite");
    expect(res.tokensIn).toBe(500);
    expect(res.tokensOut).toBe(120);
  });

  it("never calls parseMealLogDeterministic when MACROS_OPS_MODE=1", async () => {
    process.env.MACROS_OPS_MODE = "1";
    vi.mocked(runMacroOpsPipeline).mockResolvedValueOnce({
      ok: true,
      reply: "Locked in bro",
      modelUsed: "openai/gpt-oss-120b",
      tokensIn: 700,
      tokensOut: 250,
      responseTime: "300ms",
    });

    const sample =
      "100gm oats milk 400ml banana 60gm white bread 30gm peanut butter 40gm rice cooekd 200gm sattu 60gm soaychunks 90gm eggs whole 9 rice cooked 200gm burger king-bluebrery thick shake";

    const res = await runLLMPipeline({
      botId: "madrix-macros",
      messages: [{ role: "user", text: sample }],
      level: "low",
      userId: null,
    });

    expect(res.status).toBe(200);
    expect(runMacroOpsPipeline).toHaveBeenCalledTimes(1);
    expect(parseMealLogDeterministic).not.toHaveBeenCalled();
  });
});
