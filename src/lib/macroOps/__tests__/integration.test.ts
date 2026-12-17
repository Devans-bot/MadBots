import { describe, expect, it, vi } from "vitest";
import { runMacroOpsPipeline, type MacroOpsPipelineParams } from "@/lib/macroOps/runOps";
import { formatCompactTableFromRecords } from "@/lib/macroOps/compactTable";
import { createEmptyMealState, validateLlmResult, type LlmResult, type MealState } from "@/lib/macroOps/types";
import type { MacroOpsCallResult } from "@/bots/madrix-macros/groqMacro";
import type { FoodRecord } from "@/lib/foodLookup";
import { sampleRecords } from "./fixtures";

function setup() {
  const records: FoodRecord[] = sampleRecords();
  let stored: MealState = createEmptyMealState();
  const saves: MealState[] = [];
  const prompts: string[] = [];
  const llmQueue: Array<(idOf: (n: string) => string) => unknown> = [];

  const idOf = (name: string): string => {
    const t = formatCompactTableFromRecords(records);
    for (const [id, r] of t.idMap) if (r.name === name) return id;
    throw new Error(`no ${name}`);
  };

  const toolCall = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === "upsert_personal_food") {
      const rec = records.find((r) => r.name === args.replace_target);
      if (!rec) return { ok: false, error: "not found" };
      rec.name = String(args.display_name);
      rec.kcalPer100g = Number(args.kcal_per_100g);
      rec.proteinPer100g = Number(args.protein_per_100g);
      return { ok: true };
    }
    return { ok: false, error: "unsupported" };
  });

  const callLlm = vi.fn(async (p: { systemPrompt: string }): Promise<MacroOpsCallResult> => {
    prompts.push(p.systemPrompt);
    const next = llmQueue.shift();
    if (!next) throw new Error("no queued LLM response");
    const v = validateLlmResult(next(idOf));
    if (!v.ok) throw new Error(v.error);
    return { ok: true, result: v.data as LlmResult, modelUsed: "mock", responseTime: "1ms" };
  });

  const send = (message: string) =>
    runMacroOpsPipeline({
      userId: "u1",
      message,
      deps: {
        callLlm,
        loadState: async () => stored,
        saveState: async (_u, s) => {
          stored = s;
          saves.push(s);
        },
        buildTable: async () => formatCompactTableFromRecords(records),
        applyOpsDeps: {
          searchShared: async () => null,
          searchWeb: async () => null,
          estimate: async () => null,
          toolCall,
          rebuildTable: async () => formatCompactTableFromRecords(records),
        },
        skipGoalFetch: true,
      },
    } satisfies MacroOpsPipelineParams);

  return { send, llmQueue, saves, prompts, callLlm, toolCall, getState: () => stored };
}

function reply(r: Awaited<ReturnType<ReturnType<typeof setup>["send"]>>): string {
  if (!r.ok) throw new Error(r.error);
  return r.reply;
}

describe("macro ops integration (mocked LLM)", () => {
  it("handles a 5-turn conversation", async () => {
    const s = setup();

    // 1. messy first meal -> everything matched to the table
    s.llmQueue.push((id) => ({
      intent: "meal",
      greeting: "Locked in bro",
      ops: [
        { op: "add", food_id: id("Oats"), qty: 100, unit: "g", src: "100gm oats" },
        { op: "add", food_id: id("Whole milk"), qty: 400, unit: "ml", src: "mik 400ml" },
        { op: "add", food_id: id("White rice cooked"), qty: 200, unit: "g", src: "roce cooked 200gm" },
        { op: "add", food_id: id("Cooked dal"), qty: 200, unit: "g", src: "dil cooked 200gm" },
        { op: "add", food_id: id("Soyachunks"), qty: 40, unit: "g", src: "soiychunks 40gm" },
        { op: "add", food_id: id("Whole egg"), qty: 8, unit: "count", src: "egg whole 8" },
        { op: "add", food_id: id("Sattu"), qty: 60, unit: "g", src: "sattu 60gm" },
      ],
      assumptions: [],
      reply: "",
    }));
    const r1 = reply(await s.send("100gm oats mik 400ml roce cooked 200gm dil cooked 200gm soiychunks 40gm egg whole 8 sattu 60gm"));
    expect(r1).not.toContain("?");
    expect(r1).toContain("| Oats | 100g | 389 | 13g |");
    expect(r1).toContain("| Whole egg | 8 | 624 | 48g |");
    expect(r1).toContain("| White rice cooked | 200g | 260 | 0g* |");
    expect(r1).toContain("| Sattu | 60g | 248 | 13.2g |");
    expect(s.getState().items).toHaveLength(7);

    // the second prompt carries the current meal state with keys
    // 2. reduce eggs to 6
    s.llmQueue.push(() => ({
      intent: "edit",
      greeting: "Done bro",
      ops: [{ op: "set", key: "i6", qty: 6, src: "reduce eggs to 6" }],
      assumptions: [],
    }));
    const r2 = reply(await s.send("reduce eggs to 6"));
    expect(s.prompts[1]).toContain("i6|");
    expect(s.prompts[1]).toContain("|Whole egg|8|count");
    expect(r2).toContain("| Whole egg | 6 | 468 | 36g |");
    expect(r2).toContain("| Oats | 100g | 389 | 13g |");

    // 3. three changes in one reply
    s.llmQueue.push(() => ({
      intent: "edit",
      greeting: "Updated bro",
      ops: [
        { op: "set", key: "i3", qty: 300, src: "reduce rice to 300gm" },
        { op: "set", key: "i2", qty: 600, src: "increase milk to 600ml" },
        { op: "add_cal", label: "cheat meal", kcal: 200, src: "add 200 cal cheat meal" },
      ],
      assumptions: [],
    }));
    const r3 = reply(await s.send("reduce rice to 300gm and increase milk to 600ml add 200 cal cheat meal"));
    expect(r3).toContain("| White rice cooked | 300g | 390 | 0g* |");
    expect(r3).toContain("| Whole milk | 600ml | 360 | 19.2g |");
    expect(r3).toContain("| cheat meal | — | 200 | 0g* |");
    const rowKcal = [...r3.matchAll(/^\| .+? \| .+? \| (\d+) \| .+? \|$/gm)].map((m) => Number(m[1]));
    const total = Number(/calories: ([\d,]+)/.exec(r3)?.[1]?.replace(/,/g, ""));
    expect(total).toBe(rowKcal.reduce((a, b) => a + b, 0));

    // 4. table update -> user_foods updated and the meal recalculated
    s.llmQueue.push((id) => ({
      intent: "table_update",
      greeting: "Table updated bro",
      ops: [{ op: "update_food", food_id: id("Oats"), name: "Disano oats", kcal_per_100g: 356, protein_per_100g: 25 }],
      assumptions: [],
    }));
    const r4 = reply(await s.send("change oats to disano oats 356cal 25g protein"));
    expect(s.toolCall).toHaveBeenCalledWith(
      "upsert_personal_food",
      expect.objectContaining({ replace_target: "Oats", display_name: "Disano oats" }),
      "u1"
    );
    expect(r4).toContain("| Disano oats | 100g | 356 | 25g |");

    // 5. chat leaves the state untouched
    const savesBefore = s.saves.length;
    const stateBefore = JSON.stringify(s.getState());
    s.llmQueue.push(() => ({ intent: "chat", ops: [], assumptions: [], reply: "Hey bro, what did you eat? 😄" }));
    const r5 = reply(await s.send("hi"));
    expect(r5).toContain("Hey bro");
    expect(s.saves.length).toBe(savesBefore);
    expect(JSON.stringify(s.getState())).toBe(stateBefore);
    expect(s.callLlm).toHaveBeenCalledTimes(5);
  });
});
