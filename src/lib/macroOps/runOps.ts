import fs from "fs";
import path from "path";
import { getSupabaseAdmin } from "@/lib/supabase";
import { cleanReply } from "@/lib/formatReply";
import { callGroqMacroOps, type MacroOpsCallResult } from "@/bots/madrix-macros/groqMacro";
import { buildCompactTable, type CompactTable } from "@/lib/macroOps/compactTable";
import { applyOps } from "@/lib/macroOps/applyOps";
import { renderMeal } from "@/lib/macroOps/renderMeal";
import { auditOps, repairOpsFromSrc } from "@/lib/macroOps/validateOps";
import {
  createEmptyMealState,
  type MealItem,
  type MealState,
} from "@/lib/macroOps/types";
import type { FoodRecord } from "@/lib/foodLookup";

const OPS_PROMPT_PATH = path.join(process.cwd(), "src/bots/madrix-macros/macro_ops_soul.md");

export function getMealStateTtlMs(): number {
  const raw = Number(process.env.MEAL_STATE_TTL_HOURS);
  const hours = Number.isFinite(raw) && raw > 0 ? raw : 24;
  return hours * 60 * 60 * 1000;
}

export function formatCompactMealState(state: MealState, idMap: Map<string, FoodRecord>): string {
  if (state.items.length === 0) return "(empty)";
  const idToShort = new Map<string, string>();
  for (const [shortId, rec] of idMap) {
    if (rec.id) idToShort.set(rec.id, shortId);
  }
  return state.items
    .map((it) => {
      const fid = (it.foodId && idToShort.get(it.foodId)) || "-";
      return `${it.key}|${fid}|${it.name}|${it.qty}|${it.unit}`;
    })
    .join("\n");
}

export async function loadMealState(userId: string): Promise<MealState> {
  const admin = getSupabaseAdmin();
  if (!admin) return createEmptyMealState();
  const { data, error } = await admin
    .from("meal_state")
    .select("items, next_key, updated_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data) return createEmptyMealState();
  const updatedAt = new Date(String(data.updated_at)).getTime();
  if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > getMealStateTtlMs()) {
    return createEmptyMealState();
  }
  const items = Array.isArray(data.items) ? (data.items as MealItem[]) : [];
  return { items, nextKey: Number(data.next_key) || items.length + 1 };
}

export async function saveMealState(userId: string, state: MealState): Promise<void> {
  const admin = getSupabaseAdmin();
  if (!admin) return;
  const { error } = await admin.from("meal_state").upsert(
    {
      user_id: userId,
      items: state.items,
      next_key: state.nextKey,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" }
  );
  if (error) console.error("[MacroOps] Failed to save meal_state:", error.message);
}

export function loadOpsPrompt(): string {
  try {
    return fs.existsSync(OPS_PROMPT_PATH) ? fs.readFileSync(OPS_PROMPT_PATH, "utf-8") : "";
  } catch {
    return "";
  }
}

export function buildOpsSystemPrompt(basePrompt: string, table: CompactTable, state: MealState): string {
  return `${basePrompt}\n\nFOOD TABLE:\n${table.text}\n\nCURRENT MEAL:\n${formatCompactMealState(state, table.idMap)}`;
}

export type MacroOpsPipelineResult =
  | {
      ok: true;
      reply: string;
      modelUsed?: string;
      responseTime: string;
      state?: MealState;
      tokensIn?: number;
      tokensOut?: number;
    }
  | { ok: false; error: string };

export type MacroOpsPipelineParams = {
  userId?: string | null;
  message: string;
  signal?: AbortSignal;
  onStatus?: (text: string) => void;
  geminiKey?: string;
  geminiModel?: string;
  deps?: {
    callLlm?: typeof callGroqMacroOps;
    loadState?: (userId: string) => Promise<MealState>;
    saveState?: (userId: string, state: MealState) => Promise<void>;
    buildTable?: (userId: string) => Promise<CompactTable>;
    applyOpsDeps?: Parameters<typeof applyOps>[4];
    skipGoalFetch?: boolean;
  };
};

export async function runMacroOpsPipeline(params: MacroOpsPipelineParams): Promise<MacroOpsPipelineResult> {
  const { userId, message, signal, onStatus, deps } = params;
  const callLlm = deps?.callLlm ?? callGroqMacroOps;
  const loadState = deps?.loadState ?? loadMealState;
  const saveState = deps?.saveState ?? saveMealState;
  const buildTable = deps?.buildTable ?? buildCompactTable;

  const basePrompt = loadOpsPrompt();
  if (!basePrompt) return { ok: false, error: "macro_ops_soul.md missing" };

  onStatus?.("Reading your meal...");
  const state = userId ? await loadState(userId) : createEmptyMealState();
  const table: CompactTable = userId
    ? await buildTable(userId)
    : { text: "", idMap: new Map(), records: [] };

  const systemPrompt = buildOpsSystemPrompt(basePrompt, table, state);
  const llm: MacroOpsCallResult = await callLlm({
    systemPrompt,
    userMessage: message,
    validFoodIds: new Set(table.idMap.keys()),
    auditResult: (res) => {
      if (res.intent === "chat") return { ok: true };
      const audited = auditOps(res.ops, message, table.idMap, state);
      return audited.ok ? { ok: true } : { ok: false, errors: audited.errors };
    },
    geminiKey: params.geminiKey,
    geminiModel: params.geminiModel,
    signal,
  });

  if (!llm.ok || !llm.result) return { ok: false, error: llm.error || "LLM failed" };

  if (llm.result.intent === "chat") {
    return {
      ok: true,
      reply: cleanReply(llm.result.reply || ""),
      modelUsed: llm.modelUsed,
      tokensIn: llm.tokensIn,
      tokensOut: llm.tokensOut,
      responseTime: llm.responseTime,
    };
  }

  onStatus?.("Calculating macros...");
  const finalAudit = auditOps(llm.result.ops, message, table.idMap, state);
  let opsToApply = finalAudit.normalizedOps;
  const extraAssumptions: string[] = [];

  if (!finalAudit.ok) {
    const repaired = repairOpsFromSrc(llm.result.ops, message, table.idMap, state);
    opsToApply = repaired.ops;
    extraAssumptions.push(...repaired.notes);
  }

  const applied = await applyOps(state, opsToApply, table.idMap, userId, deps?.applyOpsDeps);
  if (applied.errors.length > 0) console.warn("[MacroOps] applyOps errors:", applied.errors.join(" | "));

  if (userId) await saveState(userId, applied.state);

  const records = Array.from(applied.idMap.values());
  const reply = await renderMeal(
    applied.state,
    userId,
    {
      greeting: llm.result.greeting,
      assumptions: [...llm.result.assumptions, ...extraAssumptions],
    },
    {
      records,
      skipGoalFetch: deps?.skipGoalFetch,
    }
  );

  return {
    ok: true,
    reply,
    modelUsed: llm.modelUsed,
    tokensIn: llm.tokensIn,
    tokensOut: llm.tokensOut,
    responseTime: llm.responseTime,
    state: applied.state,
  };
}
