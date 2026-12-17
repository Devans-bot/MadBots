import { describe, expect, it, vi } from "vitest";
import { applyOps, type ApplyOpsDeps } from "@/lib/macroOps/applyOps";
import { formatCompactTableFromRecords } from "@/lib/macroOps/compactTable";
import { createEmptyMealState, validateLlmResult, type MealState, type Op } from "@/lib/macroOps/types";
import { sampleRecords } from "./fixtures";

function setup() {
  const records = sampleRecords();
  const table = formatCompactTableFromRecords(records);
  const idOf = (name: string): string => {
    for (const [id, r] of table.idMap) if (r.name === name) return id;
    throw new Error(`no ${name}`);
  };
  const toolCall = vi.fn<ApplyOpsDeps["toolCall"]>(async () => ({ ok: true }));
  const deps: Partial<ApplyOpsDeps> = {
    searchShared: async () => null,
    searchWeb: async () => null,
    estimate: async () => ({ kcal: 100, protein: 5 }),
    toolCall,
    rebuildTable: async () => formatCompactTableFromRecords(records),
  };
  return { records, table, idOf, deps, toolCall };
}

async function run(state: MealState, ops: Op[], s = setup()) {
  return { s, res: await applyOps(state, ops, s.table.idMap, "u1", s.deps) };
}

describe("applyOps", () => {
  it("adds table items with stable keys", async () => {
    const s = setup();
    const { res } = await run(
      createEmptyMealState(),
      [
        { op: "add", food_id: s.idOf("Oats"), qty: 100, unit: "g" },
        { op: "add", food_id: s.idOf("Whole egg"), qty: 8, unit: "count" },
      ],
      s
    );
    expect(res.errors).toEqual([]);
    expect(res.state.items.map((i) => [i.key, i.name, i.qty, i.source])).toEqual([
      ["i1", "Oats", 100, "table"],
      ["i2", "Whole egg", 8, "table"],
    ]);
    expect(res.state.nextKey).toBe(3);
  });

  it("sets and removes by key", async () => {
    const s = setup();
    const { res: r1 } = await run(
      createEmptyMealState(),
      [
        { op: "add", food_id: s.idOf("Oats"), qty: 100, unit: "g" },
        { op: "add", food_id: s.idOf("Sattu"), qty: 60, unit: "g" },
      ],
      s
    );
    const { res } = await run(
      r1.state,
      [
        { op: "set", key: "i1", qty: 150 },
        { op: "remove", key: "i2" },
      ],
      s
    );
    expect(res.state.items).toHaveLength(1);
    expect(res.state.items[0].qty).toBe(150);
  });

  it("add_cal creates a calorie entry with 0 protein", async () => {
    const { res } = await run(createEmptyMealState(), [{ op: "add_cal", label: "cheat meal", kcal: 200 }]);
    expect(res.state.items[0]).toMatchObject({
      unit: "cal",
      source: "calorie_entry",
      estKcal: 200,
      estProtein: 0,
    });
  });

  it("reset empties the meal", async () => {
    const s = setup();
    const { res: r1 } = await run(
      createEmptyMealState(),
      [{ op: "add", food_id: s.idOf("Oats"), qty: 100, unit: "g" }],
      s
    );
    const { res } = await run(r1.state, [{ op: "reset" }], s);
    expect(res.state).toEqual({ items: [], nextKey: 1 });
  });

  it("falls back to the closest item for an invalid key and records an error", async () => {
    const s = setup();
    const { res: r1 } = await run(
      createEmptyMealState(),
      [{ op: "add", food_id: s.idOf("Whole egg"), qty: 8, unit: "count" }],
      s
    );
    const { res } = await run(r1.state, [{ op: "set", key: "egg", qty: 6 }], s);
    expect(res.errors.length).toBe(1);
    expect(res.state.items[0].qty).toBe(6);
  });

  it("reports an error for a missing key with no close match", async () => {
    const { res } = await run(createEmptyMealState(), [{ op: "remove", key: "i9" }]);
    expect(res.errors).toHaveLength(1);
    expect(res.state.items).toHaveLength(0);
  });

  it("falls back to fuzzy matching for an invalid food_id", async () => {
    const { res } = await run(createEmptyMealState(), [{ op: "add", food_id: "oats", qty: 100, unit: "g" }]);
    expect(res.state.items[0]).toMatchObject({ name: "Oats", source: "table" });
  });

  it("treats unknown foods as new and uses LLM-provided kcal/protein as an estimate", async () => {
    const { res } = await run(createEmptyMealState(), [
      { op: "add", new: { name: "samosa", qty: 2, unit: "count", kcal: 260, protein: 6 } },
    ]);
    expect(res.state.items[0]).toMatchObject({ source: "estimate", estKcal: 260, estProtein: 6 });
  });

  it("uses the Groq estimator when the LLM gave no numbers", async () => {
    const { res } = await run(createEmptyMealState(), [
      { op: "add", new: { name: "mystery dish", qty: 1, unit: "count" } },
    ]);
    expect(res.state.items[0]).toMatchObject({ source: "estimate", estKcal: 100, estProtein: 5 });
  });

  it("update_food calls the upsert tool, flags tableChanged and renames meal items", async () => {
    const s = setup();
    const { res: r1 } = await run(
      createEmptyMealState(),
      [{ op: "add", food_id: s.idOf("Oats"), qty: 100, unit: "g" }],
      s
    );
    const { res } = await run(
      r1.state,
      [{ op: "update_food", food_id: s.idOf("Oats"), name: "Disano oats", kcal_per_100g: 356, protein_per_100g: 25 }],
      s
    );
    expect(s.toolCall).toHaveBeenCalledWith(
      "upsert_personal_food",
      expect.objectContaining({ replace_target: "Oats", display_name: "Disano oats", kcal_per_100g: 356 }),
      "u1"
    );
    expect(res.tableChanged).toBe(true);
    expect(res.state.items[0].name).toBe("Disano oats");
  });

  it("delete_food calls the delete tool", async () => {
    const s = setup();
    const { res } = await run(createEmptyMealState(), [{ op: "delete_food", food_id: s.idOf("Sattu") }], s);
    expect(s.toolCall).toHaveBeenCalledWith("delete_personal_food", { display_name: "Sattu" }, "u1");
    expect(res.tableChanged).toBe(true);
  });

  it("ignores unknown ops without throwing", async () => {
    const { res } = await run(createEmptyMealState(), [{ op: "bogus" } as unknown as Op]);
    expect(res.errors[0]).toContain("Unknown op");
    expect(res.state.items).toHaveLength(0);
  });
});

describe("validateLlmResult", () => {
  const base = { intent: "meal", ops: [], assumptions: [] };

  it("accepts a valid result", () => {
    const v = validateLlmResult({ ...base, ops: [{ op: "add", food_id: "f1", qty: 100, unit: "g" }] });
    expect(v.ok).toBe(true);
  });

  it("rejects unknown ops, bad units and non-finite/negative numbers", () => {
    expect(validateLlmResult({ ...base, ops: [{ op: "nuke" }] }).ok).toBe(false);
    expect(validateLlmResult({ ...base, ops: [{ op: "add", food_id: "f1", qty: 1, unit: "cup" }] }).ok).toBe(false);
    expect(validateLlmResult({ ...base, ops: [{ op: "add", food_id: "f1", qty: -5, unit: "g" }] }).ok).toBe(false);
    expect(validateLlmResult({ ...base, ops: [{ op: "set", key: "i1", qty: Number.NaN }] }).ok).toBe(false);
    expect(validateLlmResult({ ...base, ops: [{ op: "add_cal", label: "x", kcal: Infinity }] }).ok).toBe(false);
    expect(
      validateLlmResult({ ...base, ops: [{ op: "update_food", food_id: "f1", kcal_per_100g: -1 }] }).ok
    ).toBe(false);
    expect(validateLlmResult({ intent: "wat", ops: [] }).ok).toBe(false);
    expect(validateLlmResult("nope").ok).toBe(false);
  });
});
