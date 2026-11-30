import {
  calculateMeals,
  clearMacroDbCache,
  loadDatabases,
  parseMealLogDeterministic,
} from "@/lib/calculateMacros";
import {
  getSharedFoodTable,
  getUserFoodsList,
  matchInRecords,
  OUTLET_TABLES,
  searchSharedTablesForBrandItem,
  type FoodRecord,
  type OutletTableName,
} from "@/lib/foodLookup";
import { getSupabaseAdmin } from "@/lib/supabase";

type ToolPropSpec = {
  type: "string" | "number" | "boolean";
  description: string;
  enum?: string[];
};

type ToolDef = {
  name: string;
  description: string;
  properties: Record<string, ToolPropSpec>;
  required: string[];
};

const TOOL_DEFS: ToolDef[] = [
  {
    name: "list_food_database",
    description:
      "Lists items from the user's personal database (user_foods), grocery_macros, protein_powders, or outlet menus.",
    properties: {
      database: {
        type: "string",
        enum: ["user_foods", "grocery_macros", "protein_powders", "outlets", "all"],
        description: "Which database to list.",
      },
      outlet: {
        type: "string",
        description:
          "Optional outlet table name when database='outlets' (e.g. outlet_kfc, outlet_burger_king, outlet_dominos).",
      },
    },
    required: ["database"],
  },
  {
    name: "search_food_database",
    description:
      "Searches user_foods, grocery_macros, protein_powders, and outlet tables for a food or brand item (typo-tolerant). Always call this before adding a branded food so you get exact macros from Supabase.",
    properties: {
      query: {
        type: "string",
        description: "Food or brand name to search (e.g. 'Nutrabox whey protein', 'Saffola oats', 'MyFitness peanut butter').",
      },
      scope: {
        type: "string",
        enum: ["all", "user_foods", "grocery_macros", "protein_powders", "outlets"],
        description: "Optional search scope (defaults to 'all').",
      },
    },
    required: ["query"],
  },
  {
    name: "upsert_personal_food",
    description:
      "Adds a new food or updates/replaces an existing food in the user's personal Supabase database (user_foods). Use replace_target when swapping a generic item (e.g. 'Oats' -> 'Saffola Oats').",
    properties: {
      display_name: {
        type: "string",
        description: "Display name to save in user_foods (e.g. 'Nutrabox 100% Whey Protein').",
      },
      replace_target: {
        type: "string",
        description: "Optional existing item name in user_foods to replace/update in place (e.g. 'Oats', 'Peanut butter').",
      },
      kcal_per_100g: { type: "number", description: "Calories per 100g (or 100ml)." },
      protein_per_100g: { type: "number", description: "Protein grams per 100g (or 100ml)." },
      carbs_per_100g: { type: "number", description: "Carbs grams per 100g (optional)." },
      fat_per_100g: { type: "number", description: "Fat grams per 100g (optional)." },
      serving_g: { type: "number", description: "Serving/scoop size in grams (optional)." },
      kcal_per_piece: { type: "number", description: "Calories per piece (for per-piece items like eggs)." },
      protein_per_piece: { type: "number", description: "Protein grams per piece." },
      source: {
        type: "string",
        enum: ["brand", "skill_add", "label", "user_estimate"],
        description: "Source tag (default 'brand' if from grocery/protein DB, else 'skill_add').",
      },
    },
    required: ["display_name"],
  },
  {
    name: "delete_personal_food",
    description: "Removes a food item from the user's personal database (user_foods).",
    properties: {
      display_name: {
        type: "string",
        description: "Exact or close name of the item in user_foods to remove.",
      },
    },
    required: ["display_name"],
  },
  {
    name: "recalculate_meal_log",
    description:
      "Calculates or recalculates a meal log using the user's current Supabase personal database (user_foods), outlets, groceries, and protein powders, applying all zero-protein staple rules.",
    properties: {
      meal_text: {
        type: "string",
        description: "The meal log text to calculate (e.g. '40gm banana white bread 40gm peanut butter 60gm ...').",
      },
    },
    required: ["meal_text"],
  },
];

export const GROQ_MACROS_TOOLS = TOOL_DEFS.map((t) => ({
  type: "function" as const,
  function: {
    name: t.name,
    description: t.description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(t.properties).map(([k, v]) => [
          k,
          { type: v.type, description: v.description, ...(v.enum ? { enum: v.enum } : {}) },
        ])
      ),
      required: t.required,
    },
  },
}));

export const MACROS_TOOLS = [
  {
    functionDeclarations: TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: {
        type: "OBJECT",
        properties: Object.fromEntries(
          Object.entries(t.properties).map(([k, v]) => [
            k,
            {
              type: v.type.toUpperCase(),
              description: v.description,
              ...(v.enum ? { enum: v.enum } : {}),
            },
          ])
        ),
        required: t.required,
      },
    })),
  },
];

function serializeRecord(r: FoodRecord) {
  return {
    name: r.brand && !r.name.toLowerCase().includes(r.brand.toLowerCase()) ? `${r.brand} ${r.name}` : r.name,
    raw_name: r.name,
    brand: r.brand ?? null,
    source_table: r.sourceTable,
    source_type: r.sourceType,
    kcal_per_100g: r.kcalPer100g,
    protein_per_100g: r.proteinPer100g,
    carbs_per_100g: r.carbsPer100g,
    fat_per_100g: r.fatPer100g,
    serving_g: r.servingG,
    kcal_per_piece: r.kcalPerPiece,
    protein_per_piece: r.proteinPerPiece,
  };
}

export async function handleMacrosToolCall(
  name: string,
  args: Record<string, unknown> = {},
  userId?: string | null
): Promise<Record<string, unknown>> {
  try {
    if (name === "list_food_database") {
      const database = String(args.database || "user_foods");
      const result: Record<string, unknown> = { ok: true };

      if (database === "user_foods" || database === "all") {
        if (!userId) {
          result.user_foods_error = "User is not signed in.";
        } else {
          const rows = await getUserFoodsList(userId);
          result.user_foods = rows.map(serializeRecord);
          result.user_foods_count = rows.length;
        }
      }
      if (database === "grocery_macros" || database === "all") {
        const rows = await getSharedFoodTable("grocery_macros", userId || "shared");
        result.grocery_macros = rows.map(serializeRecord);
        result.grocery_macros_count = rows.length;
      }
      if (database === "protein_powders" || database === "all") {
        const rows = await getSharedFoodTable("protein_powders", userId || "shared");
        result.protein_powders = rows.map(serializeRecord);
        result.protein_powders_count = rows.length;
      }
      if (database === "outlets") {
        const outletName = String(args.outlet || "outlet_kfc") as OutletTableName;
        const target = OUTLET_TABLES.includes(outletName) ? outletName : "outlet_kfc";
        const rows = await getSharedFoodTable(target, userId || "shared");
        result[target] = rows.map(serializeRecord);
      }
      return result;
    }

    if (name === "search_food_database") {
      const query = String(args.query || "").trim();
      const scope = String(args.scope || "all");
      if (!query) return { ok: false, error: "Empty search query." };

      const matches: Array<ReturnType<typeof serializeRecord>> = [];
      if ((scope === "all" || scope === "user_foods") && userId) {
        const userRows = await getUserFoodsList(userId);
        const hit = matchInRecords(userRows, query);
        if (hit) matches.push(serializeRecord(hit.entry));
      }

      if (scope === "grocery_macros" || scope === "protein_powders") {
        const rows = await getSharedFoodTable(scope, userId || "shared");
        const hit = matchInRecords(rows, query);
        if (hit) matches.push(serializeRecord(hit.entry));
      } else if (scope === "all" || scope === "outlets") {
        const sharedHit = await searchSharedTablesForBrandItem(query, userId || "shared");
        if (sharedHit) matches.push(serializeRecord(sharedHit));
      }

      return { ok: true, query, matches };
    }

    if (name === "upsert_personal_food") {
      if (!userId) {
        return { ok: false, error: "User must be signed in to modify their personal database." };
      }
      const admin = getSupabaseAdmin();
      if (!admin) return { ok: false, error: "Database unavailable." };

      const displayName = String(args.display_name || "").trim();
      if (!displayName) return { ok: false, error: "display_name is required." };

      const replaceTarget = args.replace_target ? String(args.replace_target).trim() : null;
      const currentRows = await getUserFoodsList(userId);
      const existingByTarget = replaceTarget ? matchInRecords(currentRows, replaceTarget)?.entry : null;
      const existingByName = matchInRecords(currentRows, displayName)?.entry;
      const rowToUpdate = existingByTarget || (existingByName?.name.toLowerCase() === displayName.toLowerCase() ? existingByName : null);

      const numOrNull = (v: unknown) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

      const payload = {
        user_id: userId,
        display_name: displayName,
        kcal_per_100g: numOrNull(args.kcal_per_100g),
        protein_per_100g: numOrNull(args.protein_per_100g),
        carbs_per_100g: numOrNull(args.carbs_per_100g),
        fat_per_100g: numOrNull(args.fat_per_100g),
        serving_g: numOrNull(args.serving_g),
        serving_ml: null,
        kcal_per_piece: numOrNull(args.kcal_per_piece),
        protein_per_piece: numOrNull(args.protein_per_piece),
        source: String(args.source || "brand"),
        count_staple_protein: false,
        updated_at: new Date().toISOString(),
      };

      const { error } = rowToUpdate?.id
        ? await admin.from("user_foods").update(payload).eq("id", rowToUpdate.id).eq("user_id", userId)
        : await admin.from("user_foods").upsert(payload, { onConflict: "user_id,display_name" });

      if (error) {
        return { ok: false, error: error.message };
      }

      clearMacroDbCache(userId);
      const updatedDb = await loadDatabases(userId);
      return {
        ok: true,
        replaced: rowToUpdate?.name ?? null,
        saved: displayName,
        user_foods_count: updatedDb.size,
      };
    }

    if (name === "delete_personal_food") {
      if (!userId) return { ok: false, error: "User must be signed in." };
      const admin = getSupabaseAdmin();
      if (!admin) return { ok: false, error: "Database unavailable." };

      const targetName = String(args.display_name || "").trim();
      const rows = await getUserFoodsList(userId);
      const hit = matchInRecords(rows, targetName);
      if (!hit?.entry.id) return { ok: false, error: `Item '${targetName}' not found in user_foods.` };

      const { error } = await admin
        .from("user_foods")
        .delete()
        .eq("id", hit.entry.id)
        .eq("user_id", userId);
      if (error) return { ok: false, error: error.message };

      clearMacroDbCache(userId);
      return { ok: true, deleted: hit.entry.name };
    }

    if (name === "recalculate_meal_log") {
      const mealText = String(args.meal_text || "").trim();
      if (!mealText) return { ok: false, error: "meal_text is required." };

      const parsed = parseMealLogDeterministic(mealText);
      if (!parsed) return { ok: false, error: "Could not parse meal_text." };

      if (userId) clearMacroDbCache(userId);
      const { markdown, items, unmatched } = await calculateMeals(parsed, userId, {
        enableAutoSearch: true,
      });
      return {
        ok: true,
        markdown,
        items_count: items.length,
        unmatched: unmatched.map((u) => u.name),
      };
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Tool execution failed" };
  }
}
