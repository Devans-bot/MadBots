import { describe, expect, it } from "vitest";
import { renderMeal } from "@/lib/macroOps/renderMeal";
import type { MealItem, MealState } from "@/lib/macroOps/types";
import { sampleRecords } from "./fixtures";

const records = sampleRecords();
const idOf = (name: string): string => {
  const r = records.find((x) => x.name === name);
  if (!r?.id) throw new Error(name);
  return r.id;
};

function table(name: string, qty: number, unit: MealItem["unit"], key: string): MealItem {
  return { key, foodId: idOf(name), name, qty, unit, source: "table" };
}

async function render(items: MealItem[], assumptions: string[] = []) {
  const state: MealState = { items, nextKey: items.length + 1 };
  return renderMeal(state, "u1", { greeting: "Got it bro", assumptions }, { records, skipGoalFetch: true });
}

describe("renderMeal", () => {
  it("shows 0g* for zero-protein staples", async () => {
    const out = await render([
      table("White rice cooked", 200, "g", "i1"),
      table("Cooked dal", 200, "g", "i2"),
    ]);
    expect(out).toContain("| White rice cooked | 200g | 260 | 0g* |");
    expect(out).toContain("| Cooked dal | 200g | 232 | 0g* |");
  });

  it("uses per-piece math for eggs", async () => {
    const out = await render([table("Whole egg", 8, "count", "i1")]);
    expect(out).toContain("| Whole egg | 8 | 624 | 48g |");
  });

  it("renders cal entries with an em dash quantity", async () => {
    const out = await render([
      { key: "i1", foodId: null, name: "cheat meal", qty: 200, unit: "cal", source: "calorie_entry", estKcal: 200, estProtein: 0 },
    ]);
    expect(out).toContain("| cheat meal | — | 200 | 0g* |");
  });

  it("makes totals equal the sum of visible integer rows", async () => {
    const out = await render([
      table("Oats", 100, "g", "i1"),
      table("Whole milk", 400, "ml", "i2"),
      table("Sattu", 60, "g", "i3"),
      table("Soyachunks", 33, "g", "i4"),
    ]);
    const rowKcal = [...out.matchAll(/^\| .+? \| .+? \| (\d+) \| .+? \|$/gm)]
      .map((m) => Number(m[1]))
      .filter((_, i) => i >= 0);
    const total = Number(/calories: ([\d,]+)/.exec(out)?.[1]?.replace(/,/g, ""));
    expect(rowKcal.length).toBe(4);
    expect(total).toBe(rowKcal.reduce((a, b) => a + b, 0));
  });

  it("marks estimated items and asks to add them", async () => {
    const out = await render(
      [{ key: "i1", foodId: null, name: "samosa", qty: 2, unit: "count", source: "estimate", estKcal: 260, estProtein: 6 }],
      ["Assumed 2 samosas, medium size"]
    );
    expect(out).toContain("| samosa | 2 | ~260 | ~6g |");
    expect(out).toContain("Estimated – want me to add samosa to your database?");
    expect(out).toContain("Assumed 2 samosas, medium size");
    expect(out).not.toMatch(/\*\*Assumed|_Assumed/);
  });

  it("includes the macro-total block", async () => {
    const out = await render([table("Oats", 100, "g", "i1")]);
    expect(out).toContain(":::macro-total\ntitle: Total Macros\ncalories: 389\nprotein: 13g\n:::");
  });
});
