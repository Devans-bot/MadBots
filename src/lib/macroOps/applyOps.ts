import {
  computeRecordMacros,
  diceSimilarity,
  clearFoodLookupCache,
  matchInRecords,
  searchSharedTablesForBrandItem,
  type FoodRecord,
} from "@/lib/foodLookup";
import {
  estimateUnknownItemWithGroq,
  searchOpenFoodFactsCached,
  type ParsedItem,
  type WebSearchFoodCandidate,
} from "@/lib/calculateMacros";
import { handleMacrosToolCall } from "@/bots/madrix-macros/tools";
import { buildCompactTable, type CompactTable } from "@/lib/macroOps/compactTable";
import type { MealItem, MealState, Op } from "@/lib/macroOps/types";

export interface ApplyOpsDeps {
  searchShared: (query: string, userId: string) => Promise<FoodRecord | null>;
  searchWeb: (query: string) => Promise<WebSearchFoodCandidate | null>;
  estimate: (item: ParsedItem) => Promise<{ kcal: number; protein: number } | null>;
  toolCall: (
    name: string,
    args: Record<string, unknown>,
    userId?: string | null
  ) => Promise<Record<string, unknown>>;
  rebuildTable: (userId: string) => Promise<CompactTable>;
}

const defaultDeps: ApplyOpsDeps = {
  searchShared: (q, uid) => searchSharedTablesForBrandItem(q, uid),
  searchWeb: (q) => searchOpenFoodFactsCached(q),
  estimate: (item) => estimateUnknownItemWithGroq(item),
  toolCall: (name, args, userId) => handleMacrosToolCall(name, args, userId),
  rebuildTable: (uid) => buildCompactTable(uid),
};

export type ApplyOpsResult = {
  state: MealState;
  errors: string[];
  tableChanged: boolean;
  idMap: Map<string, FoodRecord>;
};

function sourceFromTable(sourceTable: string): MealItem["source"] {
  if (sourceTable === "grocery_macros") return "grocery";
  if (sourceTable === "protein_powders") return "protein";
  return "outlet";
}

function mealUnit(unit: string): "g" | "ml" | "count" {
  return unit === "ml" ? "ml" : unit === "count" ? "count" : "g";
}

function findClosestItem(items: MealItem[], needle: string): MealItem | null {
  const n = needle.toLowerCase().trim();
  if (!n) return null;
  let best: MealItem | null = null;
  let bestScore = 0;
  for (const it of items) {
    const name = it.name.toLowerCase();
    let score = diceSimilarity(n, name);
    if (name.includes(n) || n.includes(name)) score = Math.max(score, 0.9);
    if (score > bestScore) {
      bestScore = score;
      best = it;
    }
  }
  return bestScore >= 0.5 ? best : null;
}

export async function applyOps(
  inputState: MealState,
  ops: Op[],
  inputIdMap: Map<string, FoodRecord>,
  userId: string | null | undefined,
  depsOverride?: Partial<ApplyOpsDeps>
): Promise<ApplyOpsResult> {
  const deps: ApplyOpsDeps = { ...defaultDeps, ...depsOverride };
  let items: MealItem[] = inputState.items.map((i) => ({ ...i }));
  let nextKey = inputState.nextKey;
  let idMap = inputIdMap;
  const errors: string[] = [];
  let tableChanged = false;

  const takeKey = (): string => `i${nextKey++}`;

  const addNew = async (n: { name: string; qty: number; unit: MealItem["unit"]; kcal?: number; protein?: number }) => {
    if (n.unit === "cal") {
      items.push({
        key: takeKey(),
        foodId: null,
        name: n.name,
        qty: n.qty,
        unit: "cal",
        source: "calorie_entry",
        estKcal: n.qty,
        estProtein: 0,
      });
      return;
    }

    const shared = await deps.searchShared(n.name, userId || "shared");
    if (shared) {
      const calc = computeRecordMacros(shared, n.qty, mealUnit(n.unit));
      items.push({
        key: takeKey(),
        foodId: null,
        name: shared.name,
        qty: n.qty,
        unit: n.unit,
        source: sourceFromTable(shared.sourceTable),
        estKcal: calc.kcal,
        estProtein: calc.protein,
      });
      return;
    }

    if (n.kcal != null && Number.isFinite(n.kcal)) {
      items.push({
        key: takeKey(),
        foodId: null,
        name: n.name,
        qty: n.qty,
        unit: n.unit,
        source: "estimate",
        estKcal: n.kcal,
        estProtein: n.protein ?? 0,
      });
      return;
    }

    const web = await deps.searchWeb(n.name);
    if (web) {
      const mult = n.unit === "count" ? n.qty : n.qty / 100;
      items.push({
        key: takeKey(),
        foodId: null,
        name: web.name || n.name,
        qty: n.qty,
        unit: n.unit,
        source: "web",
        estKcal: web.kcalPer100g * mult,
        estProtein: web.proteinPer100g * mult,
      });
      return;
    }

    const est = await deps.estimate({ name: n.name, qty: n.qty, unit: n.unit });
    if (est) {
      items.push({
        key: takeKey(),
        foodId: null,
        name: n.name,
        qty: n.qty,
        unit: n.unit,
        source: "estimate",
        estKcal: est.kcal,
        estProtein: est.protein,
      });
      return;
    }

    errors.push(`Could not resolve macros for "${n.name}"`);
  };

  for (const op of ops) {
    try {
      switch (op.op) {
        case "reset": {
          items = [];
          nextKey = 1;
          break;
        }
        case "add": {
          if ("new" in op) {
            await addNew(op.new);
            break;
          }
          let rec = idMap.get(op.food_id) ?? null;
          if (!rec) {
            rec = matchInRecords(Array.from(idMap.values()), op.food_id)?.entry ?? null;
          }
          if (rec) {
            items.push({
              key: takeKey(),
              foodId: rec.id ?? null,
              name: rec.name,
              qty: op.qty,
              unit: op.unit,
              source: "table",
            });
          } else {
            errors.push(`Unknown food_id "${op.food_id}", treated as new item`);
            await addNew({ name: op.food_id, qty: op.qty, unit: op.unit });
          }
          break;
        }
        case "set": {
          let target = items.find((i) => i.key === op.key) ?? null;
          if (!target) {
            errors.push(`Unknown item key "${op.key}"`);
            target = findClosestItem(items, op.key);
          }
          if (!target) break;
          const oldQty = target.qty;
          target.qty = op.qty;
          if (op.unit) target.unit = op.unit;
          if (target.source !== "table" && target.estKcal != null && oldQty > 0 && !op.unit) {
            const ratio = op.qty / oldQty;
            target.estKcal = target.estKcal * ratio;
            if (target.estProtein != null) target.estProtein = target.estProtein * ratio;
          }
          break;
        }
        case "remove": {
          const before = items.length;
          items = items.filter((i) => i.key !== op.key);
          if (items.length === before) errors.push(`Unknown item key "${op.key}"`);
          break;
        }
        case "add_cal": {
          items.push({
            key: takeKey(),
            foodId: null,
            name: op.label,
            qty: op.kcal,
            unit: "cal",
            source: "calorie_entry",
            estKcal: op.kcal,
            estProtein: 0,
          });
          break;
        }
        case "update_food": {
          const existing = idMap.get(op.food_id);
          if (!existing) {
            errors.push(`Unknown food_id "${op.food_id}" for update`);
            break;
          }
          const newName = op.name || existing.name;
          const res = await deps.toolCall(
            "upsert_personal_food",
            {
              replace_target: existing.name,
              display_name: newName,
              kcal_per_100g: op.kcal_per_100g ?? existing.kcalPer100g,
              protein_per_100g: op.protein_per_100g ?? existing.proteinPer100g,
              carbs_per_100g: existing.carbsPer100g,
              fat_per_100g: existing.fatPer100g,
              serving_g: existing.servingG,
              kcal_per_piece: op.kcal_per_piece ?? existing.kcalPerPiece,
              protein_per_piece: op.protein_per_piece ?? existing.proteinPerPiece,
              source: "brand",
            },
            userId
          );
          if (res.ok !== true) {
            errors.push(`update_food failed: ${String(res.error ?? "unknown error")}`);
            break;
          }
          tableChanged = true;
          if (userId) {
            clearFoodLookupCache(userId);
            const rebuilt = await deps.rebuildTable(userId);
            idMap = rebuilt.idMap;
            const updated = rebuilt.records.find((r) => r.name === newName) ?? null;
            for (const it of items) {
              if (it.foodId && it.foodId === existing.id) {
                it.name = newName;
                if (updated?.id) it.foodId = updated.id;
              }
            }
          }
          break;
        }
        case "delete_food": {
          const existing = idMap.get(op.food_id);
          if (!existing) {
            errors.push(`Unknown food_id "${op.food_id}" for delete`);
            break;
          }
          const res = await deps.toolCall("delete_personal_food", { display_name: existing.name }, userId);
          if (res.ok !== true) {
            errors.push(`delete_food failed: ${String(res.error ?? "unknown error")}`);
            break;
          }
          tableChanged = true;
          if (userId) {
            clearFoodLookupCache(userId);
            idMap = (await deps.rebuildTable(userId)).idMap;
          }
          break;
        }
        default: {
          const unknownOp = op as { op?: unknown };
          errors.push(`Unknown op: ${String(unknownOp.op)}`);
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "applyOps step failed");
    }
  }

  return { state: { items, nextKey }, errors, tableChanged, idMap };
}
