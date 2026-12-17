import type { FoodRecord } from "@/lib/foodLookup";

export function makeRecord(partial: Partial<FoodRecord> & { name: string }): FoodRecord {
  return {
    id: `id-${partial.name.toLowerCase().replace(/\s+/g, "-")}`,
    sourceTable: "user_foods",
    sourceType: "personal_default",
    kcalPer100g: null,
    proteinPer100g: null,
    carbsPer100g: null,
    fatPer100g: null,
    servingG: null,
    servingMl: null,
    kcalPerPiece: null,
    proteinPerPiece: null,
    countStapleProtein: false,
    ...partial,
  };
}

export function sampleRecords(): FoodRecord[] {
  return [
    makeRecord({ name: "Oats", kcalPer100g: 389, proteinPer100g: 13 }),
    makeRecord({ name: "Whole milk", kcalPer100g: 60, proteinPer100g: 3.2 }),
    makeRecord({ name: "White rice cooked", kcalPer100g: 130, proteinPer100g: 2.7 }),
    makeRecord({ name: "Cooked dal", kcalPer100g: 116, proteinPer100g: 9 }),
    makeRecord({ name: "Soyachunks", kcalPer100g: 345, proteinPer100g: 52 }),
    makeRecord({ name: "Whole egg", kcalPerPiece: 78, proteinPerPiece: 6 }),
    makeRecord({ name: "Sattu", kcalPer100g: 413, proteinPer100g: 22 }),
    makeRecord({ name: "Roti", kcalPer100g: 297, proteinPer100g: 9, servingG: 40 }),
  ];
}
