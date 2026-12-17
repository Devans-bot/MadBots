import { computeRecordMacros, type FoodRecord } from "@/lib/foodLookup";
import { inferNaturalUnit } from "@/lib/macroOps/compactTable";
import type { MealState, Op, Unit } from "@/lib/macroOps/types";

export type AuditResult = {
  ok: boolean;
  errors: string[];
  invalidIndices: Set<number>;
  normalizedOps: Op[];
};

export type RepairResult = {
  ops: Op[];
  notes: string[];
  droppedCount: number;
};

const EXPLICIT_UNIT_TOKEN_RE = /(\d+(?:\.\d+)?)\s*(kg|gms|gm|grams|gram|g|ml|l|kcal|cals|cal)\b/gi;
const HOUSEHOLD_UNIT_RE = /\b(cups?|bowls?|tbsp|tablespoons?|tsp|teaspoons?|glass(?:es)?|scoops?|plates?|slices?|pieces?|pcs?)\b/i;
const DELTA_EDIT_RE = /\b(more|extra|increase\s+by|add\s+\d|plus\s+\d)\b/i;

function normText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

export type ParsedSrcQuantity = {
  qty: number;
  unit?: Unit;
  explicitUnit: boolean;
};

export function parseQuantityFromSrc(src: string): ParsedSrcQuantity | null {
  const unitMatch = src.match(/(\d+(?:\.\d+)?)\s*(kg|gms|gm|grams|gram|g|ml|l|kcal|cals|cal)\b/i);
  if (unitMatch) {
    const rawNum = Number(unitMatch[1]);
    if (!Number.isFinite(rawNum) || rawNum <= 0) return null;
    const rawUnit = unitMatch[2].toLowerCase();
    if (rawUnit === "kg") return { qty: Math.round(rawNum * 1000 * 100) / 100, unit: "g", explicitUnit: true };
    if (rawUnit === "l") return { qty: Math.round(rawNum * 1000 * 100) / 100, unit: "ml", explicitUnit: true };
    if (rawUnit === "ml") return { qty: rawNum, unit: "ml", explicitUnit: true };
    if (rawUnit === "cal" || rawUnit === "cals" || rawUnit === "kcal") {
      return { qty: rawNum, unit: "cal", explicitUnit: true };
    }
    return { qty: rawNum, unit: "g", explicitUnit: true };
  }

  // Do not treat household unit quantities ("1 cup", "2 tbsp") as bare count numbers
  if (HOUSEHOLD_UNIT_RE.test(src)) return null;

  const bareMatch = src.match(/\b(\d+(?:\.\d+)?)\b/);
  if (bareMatch) {
    const rawNum = Number(bareMatch[1]);
    if (Number.isFinite(rawNum) && rawNum > 0) {
      return { qty: rawNum, explicitUnit: false };
    }
  }
  return null;
}

function extractExplicitUnitTokens(text: string): string[] {
  const tokens: string[] = [];
  let m: RegExpExecArray | null;
  const re = new RegExp(EXPLICIT_UNIT_TOKEN_RE.source, "gi");
  while ((m = re.exec(text)) !== null) {
    tokens.push(`${m[1].toLowerCase()}${m[2].toLowerCase()}`);
  }
  return tokens;
}

function labelForOp(op: Op, idMap: Map<string, FoodRecord>, state?: MealState): string {
  if (op.op === "add") {
    if ("new" in op) return op.new.name;
    return idMap.get(op.food_id)?.name ?? op.food_id;
  }
  if (op.op === "set") {
    return state?.items.find((i) => i.key === op.key)?.name ?? op.key;
  }
  if (op.op === "add_cal") return op.label;
  return op.op;
}

function resolveRecordForOp(op: Op, idMap: Map<string, FoodRecord>, state?: MealState): FoodRecord | null {
  if (op.op === "add" && "food_id" in op) {
    return idMap.get(op.food_id) ?? null;
  }
  if (op.op === "set" && state) {
    const item = state.items.find((i) => i.key === op.key);
    if (!item?.foodId) return null;
    for (const rec of idMap.values()) {
      if (rec.id === item.foodId) return rec;
    }
  }
  return null;
}

function checkUnitSanityAndZeroGuard(
  rec: FoodRecord,
  qty: number,
  unit: Unit,
  label: string
): { ok: true; qty: number; unit: Unit } | { ok: false; error: string } {
  if (unit === "cal") return { ok: true, qty, unit };

  const natural = inferNaturalUnit(rec);
  let nextQty = qty;
  let nextUnit: Unit = unit;

  // Solid food in ml (e.g. banana in ml) is invalid
  if (natural === "g" && unit === "ml") {
    return { ok: false, error: `${label}: unit 'ml' does not fit solid food (natural unit 'g')` };
  }

  // Liquid food in count without servingMl is invalid
  if (natural === "ml" && unit === "count") {
    if (rec.servingMl != null && rec.servingMl > 0) {
      nextQty = Math.round(qty * rec.servingMl * 100) / 100;
      nextUnit = "ml";
    } else {
      return { ok: false, error: `${label}: unit 'count' does not fit liquid food (natural unit 'ml')` };
    }
  }

  // Per-piece count food (e.g. Whole egg) given in g -> convert via serving_g if available
  const isPerPieceOnly =
    (rec.kcalPerPiece != null || rec.proteinPerPiece != null) &&
    rec.kcalPer100g == null &&
    rec.proteinPer100g == null;

  if (natural === "count" && unit === "g") {
    if (rec.servingG != null && rec.servingG > 0) {
      nextQty = Math.round((qty / rec.servingG) * 100) / 100;
      nextUnit = "count";
    } else if (isPerPieceOnly) {
      return { ok: false, error: `${label}: unit 'g' not supported for per-piece food without serving_g` };
    }
  }

  // Weight-only food (e.g. cooked rice) given in count -> convert via serving_g if available
  if (natural === "g" && unit === "count") {
    if (rec.servingG != null && rec.servingG > 0) {
      nextQty = Math.round(qty * rec.servingG * 100) / 100;
      nextUnit = "g";
    } else {
      return { ok: false, error: `${label}: unit 'count' not supported for gram food without serving_g` };
    }
  }

  // Zero-result guard: matched table item must not silently compute to 0 kcal and 0g protein
  const safeUnit: "g" | "ml" | "count" = nextUnit === "ml" ? "ml" : nextUnit === "count" ? "count" : "g";
  const calc = computeRecordMacros(rec, nextQty, safeUnit);
  if (Math.round(calc.kcal) === 0 && Math.round(calc.protein * 10) === 0) {
    return { ok: false, error: `${label}: computes to 0 kcal and 0g protein for ${nextQty}${nextUnit}` };
  }

  return { ok: true, qty: nextQty, unit: nextUnit };
}

/**
 * Runs all 5 code-level audits before applying LLM ops:
 * 1. Source substring check
 * 2. Quantity vs src match audit
 * 3. Explicit <number><unit> coverage audit
 * 4. Unit sanity + serving_g conversion
 * 5. Zero-result guard
 */
export function auditOps(
  ops: Op[],
  originalMessage: string,
  idMap: Map<string, FoodRecord>,
  state?: MealState
): AuditResult {
  const errors: string[] = [];
  const invalidIndices = new Set<number>();
  const normalizedOps: Op[] = ops.map((op) => ({ ...op }));
  const normMsg = normText(originalMessage);

  // Track explicit <number><unit> tokens in originalMessage for coverage audit
  const msgTokens = extractExplicitUnitTokens(originalMessage);
  const remainingTokenCounts = new Map<string, number>();
  for (const tok of msgTokens) {
    remainingTokenCounts.set(tok, (remainingTokenCounts.get(tok) ?? 0) + 1);
  }

  for (let i = 0; i < normalizedOps.length; i++) {
    const op = normalizedOps[i];
    const label = labelForOp(op, idMap, state);

    // Consume tokens from add_cal src too
    if (op.op === "add_cal") {
      if (op.src) {
        for (const tok of extractExplicitUnitTokens(op.src)) {
          const left = remainingTokenCounts.get(tok) ?? 0;
          if (left > 0) remainingTokenCounts.set(tok, left - 1);
        }
      } else {
        // Match "<kcal> cal" token in message if src omitted
        const calTok = `${op.kcal}cal`;
        const left = remainingTokenCounts.get(calTok) ?? 0;
        if (left > 0) remainingTokenCounts.set(calTok, left - 1);
      }
      continue;
    }

    if (op.op !== "add" && op.op !== "set") continue;

    // 1. Source check
    const src = op.src?.trim() ?? "";
    if (!src || !normMsg.includes(normText(src))) {
      invalidIndices.add(i);
      errors.push(`${label}: src '${src}' is missing or not found in message`);
    } else {
      // Mark explicit unit tokens inside src as covered
      for (const tok of extractExplicitUnitTokens(src)) {
        const left = remainingTokenCounts.get(tok) ?? 0;
        if (left > 0) remainingTokenCounts.set(tok, left - 1);
      }

      // 2. Quantity audit (skip bare delta edits like "add 2 more" on set)
      const isDeltaSet = op.op === "set" && DELTA_EDIT_RE.test(src);
      if (!isDeltaSet) {
        const parsedSrc = parseQuantityFromSrc(src);
        const opQty = op.op === "add" ? ("new" in op ? op.new.qty : op.qty) : op.qty;
        const opUnit = op.op === "add" ? ("new" in op ? op.new.unit : op.unit) : op.unit;
        if (parsedSrc) {
          if (Math.abs(opQty - parsedSrc.qty) > 0.01) {
            invalidIndices.add(i);
            errors.push(`${label}: qty ${opQty} does not match src '${src}'`);
          } else if (parsedSrc.explicitUnit && parsedSrc.unit && opUnit && opUnit !== parsedSrc.unit) {
            invalidIndices.add(i);
            errors.push(`${label}: unit '${opUnit}' does not match src '${src}'`);
          }
        }
      }
    }

    // 4. Unit sanity + 5. Zero-result guard for matched table items
    const rec = resolveRecordForOp(op, idMap, state);
    if (rec) {
      const currentQty = op.op === "add" ? ("new" in op ? op.new.qty : op.qty) : op.qty;
      const setKey = op.op === "set" ? op.key : null;
      const existingItem = setKey ? state?.items.find((it) => it.key === setKey) : undefined;
      const currentUnit: Unit =
        op.op === "add"
          ? "new" in op
            ? op.new.unit
            : op.unit
          : op.unit ?? existingItem?.unit ?? inferNaturalUnit(rec);

      const unitCheck = checkUnitSanityAndZeroGuard(rec, currentQty, currentUnit, label);
      if (!unitCheck.ok) {
        invalidIndices.add(i);
        errors.push(unitCheck.error);
      } else if (unitCheck.qty !== currentQty || unitCheck.unit !== currentUnit) {
        // Apply serving_g conversion onto normalizedOps
        if (op.op === "add" && "food_id" in op) {
          normalizedOps[i] = { ...op, qty: unitCheck.qty, unit: unitCheck.unit };
        } else if (op.op === "set") {
          normalizedOps[i] = { ...op, qty: unitCheck.qty, unit: unitCheck.unit };
        }
      }
    }
  }

  // 3. Coverage audit: check leftover explicit <number><unit> tokens (only for meal/edit ops)
  const hasMealOps = normalizedOps.some((o) => o.op === "add" || o.op === "set" || o.op === "add_cal");
  if (hasMealOps) {
    for (const [tok, count] of remainingTokenCounts.entries()) {
      if (count > 0) {
        errors.push(`uncovered quantity in message: '${tok}' (${count}x)`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    invalidIndices,
    normalizedOps,
  };
}

/**
 * Final code-level fallback when all models still fail the audit.
 * Fixes unambiguous qty/unit from `src` and drops ops that still fail unit sanity or compute 0 kcal.
 */
export function repairOpsFromSrc(
  ops: Op[],
  originalMessage: string,
  idMap: Map<string, FoodRecord>,
  state?: MealState
): RepairResult {
  const repaired: Op[] = [];
  const notes: string[] = [];
  let droppedCount = 0;
  const normMsg = normText(originalMessage);

  for (const rawOp of ops) {
    if (rawOp.op !== "add" && rawOp.op !== "set") {
      repaired.push(rawOp);
      continue;
    }

    let op: Op = { ...rawOp };
    const label = labelForOp(op, idMap, state);
    const src = op.src?.trim() ?? "";

    if (src && normMsg.includes(normText(src))) {
      const parsedSrc = parseQuantityFromSrc(src);
      const isDeltaSet = op.op === "set" && DELTA_EDIT_RE.test(src);
      if (parsedSrc && !isDeltaSet) {
        const curQty = op.op === "add" ? ("new" in op ? op.new.qty : op.qty) : op.qty;
        const curUnit = op.op === "add" ? ("new" in op ? op.new.unit : op.unit) : op.unit;
        const nextUnit = parsedSrc.unit ?? curUnit;

        if (Math.abs(curQty - parsedSrc.qty) > 0.01 || (parsedSrc.unit && curUnit && curUnit !== parsedSrc.unit)) {
          if (op.op === "add" && "new" in op) {
            op = {
              ...op,
              new: { ...op.new, qty: parsedSrc.qty, unit: nextUnit ?? op.new.unit },
            };
          } else if (op.op === "add" && "food_id" in op) {
            op = { ...op, qty: parsedSrc.qty, unit: nextUnit ?? op.unit };
          } else if (op.op === "set") {
            op = { ...op, qty: parsedSrc.qty, ...(nextUnit ? { unit: nextUnit } : {}) };
          }
          const displayUnit = nextUnit === "count" ? "" : nextUnit ?? "";
          notes.push(`I corrected ${label} to ${parsedSrc.qty}${displayUnit} from your message`);
        }
      }
    }

    const rec = resolveRecordForOp(op, idMap, state);
    if (rec) {
      const qty = op.op === "add" ? ("new" in op ? op.new.qty : op.qty) : op.qty;
      const setKey = op.op === "set" ? op.key : null;
      const existingItem = setKey ? state?.items.find((it) => it.key === setKey) : undefined;
      const unit: Unit =
        op.op === "add"
          ? "new" in op
            ? op.new.unit
            : op.unit
          : op.unit ?? existingItem?.unit ?? inferNaturalUnit(rec);

      const check = checkUnitSanityAndZeroGuard(rec, qty, unit, label);
      if (!check.ok) {
        droppedCount++;
        continue;
      }
      if (check.qty !== qty || check.unit !== unit) {
        if (op.op === "add" && "food_id" in op) {
          op = { ...op, qty: check.qty, unit: check.unit };
        } else if (op.op === "set") {
          op = { ...op, qty: check.qty, unit: check.unit };
        }
      }
    }

    repaired.push(op);
  }

  return { ops: repaired, notes, droppedCount };
}
