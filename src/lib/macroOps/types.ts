export type Unit = "g" | "ml" | "count" | "cal";

export type MealItem = {
  key: string; // "i1", "i2"… stable inside the state
  foodId: string | null; // uuid of user_foods row, null for non-table items
  name: string;
  qty: number;
  unit: Unit;
  source: "table" | "outlet" | "grocery" | "protein" | "web" | "estimate" | "calorie_entry";
  estKcal?: number; // total kcal for non-table/estimated items
  estProtein?: number; // total protein for non-table/estimated items
};

export type MealState = { items: MealItem[]; nextKey: number };

export type Op =
  | { op: "add"; food_id: string; qty: number; unit: Unit; src?: string }
  | { op: "add"; new: { name: string; qty: number; unit: Unit; kcal?: number; protein?: number }; src?: string }
  | { op: "set"; key: string; qty: number; unit?: Unit; src?: string }
  | { op: "remove"; key: string }
  | { op: "add_cal"; label: string; kcal: number; src?: string }
  | {
      op: "update_food";
      food_id: string;
      name?: string;
      kcal_per_100g?: number;
      protein_per_100g?: number;
      kcal_per_piece?: number;
      protein_per_piece?: number;
    }
  | { op: "delete_food"; food_id: string }
  | { op: "reset" };

export type Intent = "meal" | "edit" | "table_update" | "chat";

export type LlmResult = {
  intent: Intent;
  greeting?: string;
  ops: Op[];
  assumptions: string[];
  reply?: string; // only for intent "chat"
};

export const VALID_UNITS: readonly Unit[] = ["g", "ml", "count", "cal"];
export const VALID_INTENTS: readonly Intent[] = ["meal", "edit", "table_update", "chat"];

export function createEmptyMealState(): MealState {
  return { items: [], nextKey: 1 };
}

export type ValidationResult = { ok: true; data: LlmResult } | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isPositiveNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function isUnit(v: unknown): v is Unit {
  return typeof v === "string" && (VALID_UNITS as readonly string[]).includes(v);
}

function optionalNonNegative(o: Record<string, unknown>, field: string): string | null {
  if (o[field] === undefined || o[field] === null) return null;
  return isNonNegativeNumber(o[field]) ? null : `${field} must be a non-negative finite number`;
}

export function validateOp(raw: unknown): { ok: true; op: Op } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "op must be an object" };
  const name = raw.op;
  switch (name) {
    case "add": {
      if (isRecord(raw.new)) {
        const n = raw.new;
        if (!isNonEmptyString(n.name)) return { ok: false, error: "add.new.name required" };
        if (!isPositiveNumber(n.qty)) return { ok: false, error: "add.new.qty must be > 0" };
        if (!isUnit(n.unit)) return { ok: false, error: "add.new.unit invalid" };
        const e1 = optionalNonNegative(n, "kcal");
        if (e1) return { ok: false, error: `add.new.${e1}` };
        const e2 = optionalNonNegative(n, "protein");
        if (e2) return { ok: false, error: `add.new.${e2}` };
        return {
          ok: true,
          op: {
            op: "add",
            new: {
              name: n.name.trim(),
              qty: n.qty,
              unit: n.unit,
              ...(typeof n.kcal === "number" ? { kcal: n.kcal } : {}),
              ...(typeof n.protein === "number" ? { protein: n.protein } : {}),
            },
            ...(isNonEmptyString(raw.src) ? { src: raw.src.trim() } : {}),
          },
        };
      }
      if (!isNonEmptyString(raw.food_id)) return { ok: false, error: "add.food_id required" };
      if (!isPositiveNumber(raw.qty)) return { ok: false, error: "add.qty must be > 0" };
      if (!isUnit(raw.unit)) return { ok: false, error: "add.unit invalid" };
      return {
        ok: true,
        op: {
          op: "add",
          food_id: raw.food_id.trim(),
          qty: raw.qty,
          unit: raw.unit,
          ...(isNonEmptyString(raw.src) ? { src: raw.src.trim() } : {}),
        },
      };
    }
    case "set": {
      if (!isNonEmptyString(raw.key)) return { ok: false, error: "set.key required" };
      if (!isPositiveNumber(raw.qty)) return { ok: false, error: "set.qty must be > 0" };
      if (raw.unit !== undefined && raw.unit !== null && !isUnit(raw.unit)) {
        return { ok: false, error: "set.unit invalid" };
      }
      return {
        ok: true,
        op: {
          op: "set",
          key: raw.key.trim(),
          qty: raw.qty,
          ...(isUnit(raw.unit) ? { unit: raw.unit } : {}),
          ...(isNonEmptyString(raw.src) ? { src: raw.src.trim() } : {}),
        },
      };
    }
    case "remove": {
      if (!isNonEmptyString(raw.key)) return { ok: false, error: "remove.key required" };
      return { ok: true, op: { op: "remove", key: raw.key.trim() } };
    }
    case "add_cal": {
      if (!isNonEmptyString(raw.label)) return { ok: false, error: "add_cal.label required" };
      if (!isPositiveNumber(raw.kcal)) return { ok: false, error: "add_cal.kcal must be > 0" };
      return {
        ok: true,
        op: {
          op: "add_cal",
          label: raw.label.trim(),
          kcal: raw.kcal,
          ...(isNonEmptyString(raw.src) ? { src: raw.src.trim() } : {}),
        },
      };
    }
    case "update_food": {
      if (!isNonEmptyString(raw.food_id)) return { ok: false, error: "update_food.food_id required" };
      if (raw.name !== undefined && raw.name !== null && !isNonEmptyString(raw.name)) {
        return { ok: false, error: "update_food.name invalid" };
      }
      for (const f of ["kcal_per_100g", "protein_per_100g", "kcal_per_piece", "protein_per_piece"]) {
        const e = optionalNonNegative(raw, f);
        if (e) return { ok: false, error: `update_food.${e}` };
      }
      const op: Op = { op: "update_food", food_id: raw.food_id.trim() };
      if (isNonEmptyString(raw.name)) op.name = raw.name.trim();
      if (typeof raw.kcal_per_100g === "number") op.kcal_per_100g = raw.kcal_per_100g;
      if (typeof raw.protein_per_100g === "number") op.protein_per_100g = raw.protein_per_100g;
      if (typeof raw.kcal_per_piece === "number") op.kcal_per_piece = raw.kcal_per_piece;
      if (typeof raw.protein_per_piece === "number") op.protein_per_piece = raw.protein_per_piece;
      return { ok: true, op };
    }
    case "delete_food": {
      if (!isNonEmptyString(raw.food_id)) return { ok: false, error: "delete_food.food_id required" };
      return { ok: true, op: { op: "delete_food", food_id: raw.food_id.trim() } };
    }
    case "reset":
      return { ok: true, op: { op: "reset" } };
    default:
      return { ok: false, error: `unknown op: ${String(name)}` };
  }
}

/** Strict validation of the LLM JSON. Any invalid/unknown op rejects the whole result. */
export function validateLlmResult(raw: unknown): ValidationResult {
  if (!isRecord(raw)) return { ok: false, error: "result must be an object" };
  const intent = raw.intent;
  if (typeof intent !== "string" || !(VALID_INTENTS as readonly string[]).includes(intent)) {
    return { ok: false, error: "invalid intent" };
  }
  if (!Array.isArray(raw.ops)) return { ok: false, error: "ops must be an array" };

  const ops: Op[] = [];
  for (const rawOp of raw.ops) {
    const v = validateOp(rawOp);
    if (!v.ok) return { ok: false, error: v.error };
    ops.push(v.op);
  }

  const assumptions = Array.isArray(raw.assumptions)
    ? raw.assumptions.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
    : [];

  return {
    ok: true,
    data: {
      intent: intent as Intent,
      greeting: typeof raw.greeting === "string" ? raw.greeting : undefined,
      ops,
      assumptions,
      reply: typeof raw.reply === "string" ? raw.reply : undefined,
    },
  };
}
