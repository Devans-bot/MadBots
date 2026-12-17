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

  it("formats per-100g, per-piece and serving lines", () => {
    const { text } = formatCompactTableFromRecords(sampleRecords());
    expect(text).toContain("|Oats|100g|389|13");
    expect(text).toContain("|Whole egg|pc|78|6");
    expect(text).toContain("|Roti|pc40g|297|9");
  });

  it("defaults roti serving to 40g and sorts ascending with f1..fN ids", () => {
    const t = formatCompactTableFromRecords([
      makeRecord({ name: "Roti", kcalPer100g: 297, proteinPer100g: 9, servingG: 100 }),
      makeRecord({ name: "Apple", kcalPer100g: 52, proteinPer100g: 0.3 }),
    ]);
    const lines = t.text.split("\n");
    expect(lines[0].startsWith("f1|Apple|")).toBe(true);
    expect(lines[1]).toBe("f2|Roti|pc40g|297|9");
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
