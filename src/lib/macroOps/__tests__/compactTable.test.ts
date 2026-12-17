import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRecord, sampleRecords } from "./fixtures";

vi.mock("@/lib/foodLookup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/foodLookup")>();
  return { ...actual, getUserFoodsList: vi.fn() };
});

import { clearFoodLookupCache, getUserFoodsList } from "@/lib/foodLookup";
import { buildCompactTable, formatCompactTableFromRecords } from "@/lib/macroOps/compactTable";

describe("compactTable", () => {
  beforeEach(() => {
    vi.mocked(getUserFoodsList).mockReset();
    clearFoodLookupCache();
  });

  it("is byte-identical across calls and independent of input order", () => {
    const a = formatCompactTableFromRecords(sampleRecords());
    const b = formatCompactTableFromRecords([...sampleRecords()].reverse());
    expect(a.text).toBe(b.text);
    expect(a.text).toBe(formatCompactTableFromRecords(sampleRecords()).text);
  });

  it("formats g, ml, and count natural unit lines", () => {
    const { text } = formatCompactTableFromRecords(sampleRecords());
    expect(text).toContain("|Oats|g|389|13");
    expect(text).toContain("|Whole milk|ml|60|3.2");
    expect(text).toContain("|Whole egg|count|78|6");
    expect(text).toContain("|Roti|count|297|9");
  });

  it("sorts ascending with f1..fN ids and natural unit column", () => {
    const t = formatCompactTableFromRecords([
      makeRecord({ name: "Roti", kcalPer100g: 297, proteinPer100g: 9, servingG: 40 }),
      makeRecord({ name: "Apple", kcalPer100g: 52, proteinPer100g: 0.3 }),
    ]);
    const lines = t.text.split("\n");
    expect(lines[0]).toBe("f1|Apple|g|52|0.3");
    expect(lines[1]).toBe("f2|Roti|count|297|9");
    expect(t.idMap.get("f2")?.name).toBe("Roti");
  });

  it("caches per user and is invalidated by clearFoodLookupCache", async () => {
    vi.mocked(getUserFoodsList).mockResolvedValue(sampleRecords());
    const first = await buildCompactTable("u1");
    const second = await buildCompactTable("u1");
    expect(second.text).toBe(first.text);
    expect(getUserFoodsList).toHaveBeenCalledTimes(1);

    clearFoodLookupCache("u1");
    await buildCompactTable("u1");
    expect(getUserFoodsList).toHaveBeenCalledTimes(2);
  });
});
