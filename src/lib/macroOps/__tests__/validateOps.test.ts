import { describe, expect, it, vi } from "vitest";
import { formatCompactTableFromRecords } from "@/lib/macroOps/compactTable";
import { auditOps, repairOpsFromSrc } from "@/lib/macroOps/validateOps";
import { runMacroOpsPipeline } from "@/lib/macroOps/runOps";
import { createEmptyMealState, type LlmResult, type Op } from "@/lib/macroOps/types";
import type { MacroOpsCallResult } from "@/bots/madrix-macros/groqMacro";
import { makeRecord, sampleRecords } from "./fixtures";

const SAMPLE_MSG =
  "100gm oats milk 400ml banana 60gm white bread 30gm peanut butter 40gm rice cooekd 200gm sattu 60gm soaychunks 90gm eggs whole 9 rice cooked 200gm burger king-bluebrery thick shake";

function fullRecords() {
  return [
    ...sampleRecords(),
    makeRecord({ name: "Banana", kcalPer100g: 89, proteinPer100g: 1.1 }),
    makeRecord({ name: "White bread", kcalPer100g: 265, proteinPer100g: 9 }),
    makeRecord({ name: "Peanut butter", kcalPer100g: 588, proteinPer100g: 25 }),
  ];
}

function idMapFor(records = fullRecords()) {
  const table = formatCompactTableFromRecords(records);
  const idOf = (name: string): string => {
    for (const [id, r] of table.idMap) if (r.name === name) return id;
    throw new Error(`Missing record ${name}`);
  };
  return { table, idOf };
}

describe("validateOps & regression", () => {
  it("parses and renders the exact 11-item sample message with exact integer total", async () => {
    const records = fullRecords();
    const { table, idOf } = idMapFor(records);
    const bkShake = makeRecord({
      name: "Blueberry Thick Shake",
      sourceTable: "outlet_burger_king",
      sourceType: "outlet",
      kcalPer100g: 150,
      proteinPer100g: 4,
      servingG: 300,
    });

    const llmResult: LlmResult = {
      intent: "meal",
      greeting: "Locked in bro",
      ops: [
        { op: "add", food_id: idOf("Oats"), qty: 100, unit: "g", src: "100gm oats" },
        { op: "add", food_id: idOf("Whole milk"), qty: 400, unit: "ml", src: "milk 400ml" },
        { op: "add", food_id: idOf("Banana"), qty: 60, unit: "g", src: "banana 60gm" },
        { op: "add", food_id: idOf("White bread"), qty: 30, unit: "g", src: "white bread 30gm" },
        { op: "add", food_id: idOf("Peanut butter"), qty: 40, unit: "g", src: "peanut butter 40gm" },
        { op: "add", food_id: idOf("White rice cooked"), qty: 200, unit: "g", src: "rice cooekd 200gm" },
        { op: "add", food_id: idOf("Sattu"), qty: 60, unit: "g", src: "sattu 60gm" },
        { op: "add", food_id: idOf("Soyachunks"), qty: 90, unit: "g", src: "soaychunks 90gm" },
        { op: "add", food_id: idOf("Whole egg"), qty: 9, unit: "count", src: "eggs whole 9" },
        { op: "add", food_id: idOf("White rice cooked"), qty: 200, unit: "g", src: "rice cooked 200gm" },
        {
          op: "add",
          new: { name: "Burger King Blueberry Thick Shake", qty: 1, unit: "count", kcal: 450, protein: 12 },
          src: "burger king-bluebrery thick shake",
        },
      ],
      assumptions: ["Kept both 200g cooked rice portions as separate lines"],
      reply: "",
    };

    const audit = auditOps(llmResult.ops, SAMPLE_MSG, table.idMap);
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);

    let savedState = createEmptyMealState();
    const res = await runMacroOpsPipeline({
      userId: "u1",
      message: SAMPLE_MSG,
      deps: {
        callLlm: async () => ({
          ok: true,
          result: llmResult,
          modelUsed: "openai/gpt-oss-120b",
          tokensIn: 650,
          tokensOut: 320,
          responseTime: "420ms",
        }),
        loadState: async () => createEmptyMealState(),
        saveState: async (_u, st) => {
          savedState = st;
        },
        buildTable: async () => table,
        applyOpsDeps: {
          searchShared: async (q) => (/blueberry.*shake/i.test(q) ? bkShake : null),
          searchWeb: async () => null,
          estimate: async () => null,
        },
        skipGoalFetch: true,
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(savedState.items).toHaveLength(11);
    expect(res.reply).toContain("| Oats | 100g | 389 | 13g |");
    expect(res.reply).toContain("| Whole milk | 400ml | 240 | 12.8g |");
    expect(res.reply).toContain("| Whole egg | 9 | 702 | 54g |");
    expect(res.reply).toContain("| Blueberry Thick Shake | 1 | 450 | 12g |");
    expect(res.reply.match(/\| White rice cooked \| 200g \| 260 \| 0g\* \|/g)?.length).toBe(2);

    const rowKcal = [...res.reply.matchAll(/^\| .+? \| .+? \| ~?(\d+) \| .+? \|$/gm)].map((m) => Number(m[1]));
    const total = Number(/calories: ([\d,]+)/.exec(res.reply)?.[1]?.replace(/,/g, ""));
    expect(rowKcal).toHaveLength(11);
    expect(total).toBe(rowKcal.reduce((a, b) => a + b, 0));
  });

  it("rejects mis-bound quantities, triggers audit retry, and repairs from src on final fallback", async () => {
    const records = fullRecords();
    const { table, idOf } = idMapFor(records);
    const buggyOps: Op[] = [
      { op: "add", food_id: idOf("Banana"), qty: 400, unit: "ml", src: "banana 60gm" },
      { op: "add", food_id: idOf("White bread"), qty: 60, unit: "g", src: "white bread 30gm" },
      { op: "add", food_id: idOf("Whole egg"), qty: 90, unit: "g", src: "eggs whole 9" },
      { op: "add", food_id: idOf("White rice cooked"), qty: 9, unit: "count", src: "rice cooked 200gm" },
    ];

    const audit = auditOps(buggyOps, SAMPLE_MSG, table.idMap);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes("Banana") && e.includes("does not match src"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("White bread") && e.includes("does not match src"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("Whole egg"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("White rice cooked"))).toBe(true);

    // Simulate runMacroOpsPipeline when auditResult is invoked and final model still fails
    const auditCallback = vi.fn();
    const res = await runMacroOpsPipeline({
      userId: "u1",
      message: "banana 60gm white bread 30gm rice cooked 200gm",
      deps: {
        callLlm: async (p): Promise<MacroOpsCallResult> => {
          const candidate: LlmResult = {
            intent: "meal",
            greeting: "Got it bro",
            ops: [
              { op: "add", food_id: idOf("Banana"), qty: 400, unit: "ml", src: "banana 60gm" },
              { op: "add", food_id: idOf("White bread"), qty: 60, unit: "g", src: "white bread 30gm" },
              { op: "add", food_id: idOf("White rice cooked"), qty: 9, unit: "count", src: "rice cooked 200gm" },
            ],
            assumptions: [],
          };
          const a = p.auditResult?.(candidate);
          auditCallback(a);
          return {
            ok: true,
            result: candidate,
            auditErrors: a && !a.ok ? a.errors : undefined,
            modelUsed: "openai/gpt-oss-20b",
            responseTime: "50ms",
          };
        },
        loadState: async () => createEmptyMealState(),
        saveState: async () => {},
        buildTable: async () => table,
        skipGoalFetch: true,
      },
    });

    expect(auditCallback).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.reply).toContain("| Banana | 60g | 53 | 0.7g |");
    expect(res.reply).toContain("| White bread | 30g | 80 | 2.7g |");
    expect(res.reply).toContain("| White rice cooked | 200g | 260 | 0g* |");
    expect(res.reply).toContain("I corrected Banana to 60g from your message");
    expect(res.reply).toContain("I corrected White bread to 30g from your message");
    expect(res.reply).toContain("I corrected White rice cooked to 200g from your message");
  });

  it("enforces unit sanity: converts egg in g via serving_g, rejects banana in ml and zero-result items", () => {
    const eggWithServing = makeRecord({
      name: "Whole egg",
      kcalPerPiece: 78,
      proteinPerPiece: 6,
      servingG: 50,
    });
    const banana = makeRecord({ name: "Banana", kcalPer100g: 89, proteinPer100g: 1.1 });
    const zeroFood = makeRecord({ name: "Mystery zero", kcalPer100g: 0, proteinPer100g: 0 });
    const table = formatCompactTableFromRecords([eggWithServing, banana, zeroFood]);
    const idOf = (name: string) => {
      for (const [id, r] of table.idMap) if (r.name === name) return id;
      throw new Error(name);
    };

    // Egg in g with servingG=50 converts 100g -> 2 count
    const eggAudit = auditOps(
      [{ op: "add", food_id: idOf("Whole egg"), qty: 100, unit: "g", src: "100gm egg" }],
      "100gm egg",
      table.idMap
    );
    expect(eggAudit.ok).toBe(true);
    expect(eggAudit.normalizedOps[0]).toMatchObject({ qty: 2, unit: "count" });

    // Banana in ml is rejected and dropped by repair
    const bananaOps: Op[] = [
      { op: "add", food_id: idOf("Banana"), qty: 100, unit: "ml", src: "banana 100ml" },
    ];
    const bananaAudit = auditOps(bananaOps, "banana 100ml", table.idMap);
    expect(bananaAudit.ok).toBe(false);
    expect(bananaAudit.errors[0]).toContain("ml");
    const repairedBanana = repairOpsFromSrc(bananaOps, "banana 100ml", table.idMap);
    expect(repairedBanana.ops).toHaveLength(0);
    expect(repairedBanana.droppedCount).toBe(1);

    // Zero-result item (0 kcal and 0g protein) is rejected
    const zeroAudit = auditOps(
      [{ op: "add", food_id: idOf("Mystery zero"), qty: 100, unit: "g", src: "100gm mystery zero" }],
      "100gm mystery zero",
      table.idMap
    );
    expect(zeroAudit.ok).toBe(false);
    expect(zeroAudit.errors[0]).toContain("0 kcal and 0g protein");
  });

  it("resolves typos (roce cooked, dil, soiychunks, mik) to table ids cleanly", async () => {
    const records = fullRecords();
    const { table, idOf } = idMapFor(records);
    const msg = "roce cooked 200gm dil 200gm soiychunks 40gm mik 400ml";
    const ops: Op[] = [
      { op: "add", food_id: idOf("White rice cooked"), qty: 200, unit: "g", src: "roce cooked 200gm" },
      { op: "add", food_id: idOf("Cooked dal"), qty: 200, unit: "g", src: "dil 200gm" },
      { op: "add", food_id: idOf("Soyachunks"), qty: 40, unit: "g", src: "soiychunks 40gm" },
      { op: "add", food_id: idOf("Whole milk"), qty: 400, unit: "ml", src: "mik 400ml" },
    ];
    const audit = auditOps(ops, msg, table.idMap);
    expect(audit.ok).toBe(true);
  });
});
