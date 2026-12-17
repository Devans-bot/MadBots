import { createSupabaseServerClient } from "@/lib/supabase/server";

export type FoodSourceType =
  | "personal_default"
  | "skill_add"
  | "search"
  | "web"
  | "outlet"
  | "grocery"
  | "protein_powder"
  | "common"
  | "brand"
  | "label"
  | "user_estimate";

export interface FoodRecord {
  id?: string;
  name: string;
  itemName?: string | null;
  brand?: string | null;
  sourceTable: string;
  sourceType: FoodSourceType;
  kcalPer100g: number | null;
  proteinPer100g: number | null;
  carbsPer100g: number | null;
  fatPer100g: number | null;
  servingG: number | null;
  servingMl: number | null;
  kcalPerPiece: number | null;
  proteinPerPiece: number | null;
  countStapleProtein: boolean;
}

export interface LookupMatch {
  entry: FoodRecord;
  matchedVia: "exact" | "alias" | "token" | "fuzzy";
  queryName: string;
  displayMatchNote?: string;
}

export const OUTLET_TABLES = [
  "outlet_kfc",
  "outlet_burger_singh",
  "outlet_jatt_rolls",
  "outlet_the_waffle_co",
  "outlet_belgian_waffle_co",
  "outlet_burger_king",
  "outlet_dominos",
] as const;

export type OutletTableName = (typeof OUTLET_TABLES)[number];

const STOP_WORDS = new Set(["the", "a", "an", "with", "of", "and", "in", "for"]);
const KEEP_TRAILING_S = new Set(["oats", "fries", "chips", "nuggets", "chunks", "soyachunks"]);

export const DEFAULT_ALIASES: Record<string, string> = {
  egg: "Whole egg",
  eggs: "Whole egg",
  "whole egg": "Whole egg",
  "whole eggs": "Whole egg",
  "eggs whole": "Whole egg",
  "boiled egg": "Whole egg",
  "boiled eggs": "Whole egg",
  rice: "White rice cooked",
  "rice cooked": "White rice cooked",
  "cooked rice": "White rice cooked",
  "white rice cooked": "White rice cooked",
  soya: "Soyachunks",
  soyachunk: "Soyachunks",
  "soya chunk": "Soyachunks",
  "soya chunks": "Soyachunks",
  soyachunks: "Soyachunks",
  soyabean: "Soyachunks",
  soyabeans: "Soyachunks",
  soybean: "Soyachunks",
  soybeans: "Soyachunks",
  chicken: "Chicken breast raw",
  "chicken breast": "Chicken breast raw",
  "chicken breast raw": "Chicken breast raw",
  dal: "Cooked dal",
  "dal cooked": "Cooked dal",
  "cooked dal": "Cooked dal",
  milk: "Whole milk",
  "whole milk": "Whole milk",
  roti: "Roti",
  oats: "Oats",
};

const CACHE_TTL_MS = 5 * 60 * 1000;
const tableCache = new Map<string, { rows: FoodRecord[]; expiresAt: number }>();

const clearListeners: Array<(userId?: string) => void> = [];

export function onFoodLookupCacheClear(listener: (userId?: string) => void): void {
  if (!clearListeners.includes(listener)) clearListeners.push(listener);
}

export const NEW_USER_ONBOARDING_PROMPT =
  "Before we start calculating your daily diet macros, shall we prepare your personal database?";

export function clearFoodLookupCache(userId?: string): void {
  if (!userId) {
    tableCache.clear();
  } else {
    for (const key of Array.from(tableCache.keys())) {
      if (key.startsWith(`${userId}:`)) {
        tableCache.delete(key);
      }
    }
  }
  for (const listener of clearListeners) listener(userId);
}

export function normalizeTokens(raw: string): string[] {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !STOP_WORDS.has(tok))
    .map((tok) => {
      if (KEEP_TRAILING_S.has(tok)) return tok;
      if (tok.length > 3 && tok.endsWith("s") && !tok.endsWith("ss")) {
        return tok.slice(0, -1);
      }
      return tok;
    });
}

export function sortedTokenKey(raw: string): string {
  return [...normalizeTokens(raw)].sort().join(" ");
}

export function diceSimilarity(a: string, b: string): number {
  const s1 = a.toLowerCase().trim();
  const s2 = b.toLowerCase().trim();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;
  const bigrams = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const cnt = bigrams.get(bg) || 0;
    if (cnt > 0) {
      bigrams.set(bg, cnt - 1);
      hits++;
    }
  }
  return (2 * hits) / (s1.length - 1 + (s2.length - 1));
}

export function isZeroProteinStaple(entry: FoodRecord): boolean {
  if (entry.countStapleProtein) return false;
  const lower = entry.name.toLowerCase();
  if (/\braw\b/.test(lower)) return false;
  return (
    /\bcooked\s+rice\b|\bwhite\s+rice\s+cooked\b/.test(lower) ||
    /\bcooked\s+dal\b/.test(lower) ||
    /\bmaggi\b/.test(lower)
  );
}

export function computeRecordMacros(
  entry: FoodRecord,
  qty: number,
  unit: "g" | "ml" | "count"
): {
  kcal: number;
  protein: number;
  carbs: number | null;
  fat: number | null;
  zeroedProtein: boolean;
} {
  let kcal = 0;
  let protein = 0;
  let carbs: number | null = null;
  let fat: number | null = null;

  if (unit === "count" && (entry.kcalPerPiece != null || entry.proteinPerPiece != null)) {
    // Per-piece items (e.g. Whole egg): never convert pieces to grams
    kcal = qty * (entry.kcalPerPiece ?? 0);
    protein = qty * (entry.proteinPerPiece ?? 0);
    carbs = entry.carbsPer100g != null && entry.servingG ? qty * entry.servingG * (entry.carbsPer100g / 100) : null;
    fat = entry.fatPer100g != null && entry.servingG ? qty * entry.servingG * (entry.fatPer100g / 100) : null;
  } else if (unit === "count") {
    // Serving-based items (e.g. outlets store per-100g + serving_g)
    const servingG =
      entry.name.toLowerCase() === "roti" && (entry.servingG == null || entry.servingG === 100)
        ? 40
        : (entry.servingG ?? 100);
    const mult = (qty * servingG) / 100;
    kcal = mult * (entry.kcalPer100g ?? 0);
    protein = mult * (entry.proteinPer100g ?? 0);
    carbs = entry.carbsPer100g != null ? mult * entry.carbsPer100g : null;
    fat = entry.fatPer100g != null ? mult * entry.fatPer100g : null;
  } else {
    // Per 100g / 100ml items
    const mult = qty / 100;
    kcal = mult * (entry.kcalPer100g ?? 0);
    protein = mult * (entry.proteinPer100g ?? 0);
    carbs = entry.carbsPer100g != null ? mult * entry.carbsPer100g : null;
    fat = entry.fatPer100g != null ? mult * entry.fatPer100g : null;
  }

  const zeroedProtein = isZeroProteinStaple(entry);
  if (zeroedProtein) {
    protein = 0;
  }

  return { kcal, protein, carbs, fat, zeroedProtein };
}

export function matchInRecords(
  records: FoodRecord[],
  rawQuery: string,
  userAliases?: Record<string, string>
): LookupMatch | null {
  const query = String(rawQuery || "")
    .trim()
    .replace(/^(?:burger\s*king|bk|kfc|domino'?s|burger\s*singh|jatt\s*rolls|the\s*waffle\s*co|belgian\s*waffle\s*co)\s+/i, "");
  const lower = query.toLowerCase();
  if (!lower || records.length === 0) return null;

  // 1. Exact name or itemName match
  const mergedAliases = userAliases ? { ...DEFAULT_ALIASES, ...userAliases } : DEFAULT_ALIASES;
  const queryTokenKey = sortedTokenKey(query);
  for (const r of records) {
    if (r.name.toLowerCase() === lower || (r.itemName && r.itemName.toLowerCase() === lower)) {
      const hasAliasNote = Boolean(mergedAliases[lower] || mergedAliases[queryTokenKey]);
      return {
        entry: r,
        matchedVia: "exact",
        queryName: query,
        displayMatchNote: hasAliasNote ? `${query} -> ${r.name} (matched)` : undefined,
      };
    }
  }

  // 2. Alias match (per-user alias map + default alias map)
  const collapsedLower = lower.replace(/\s+/g, "");
  const aliasTarget =
    mergedAliases[lower] ?? mergedAliases[queryTokenKey] ?? mergedAliases[collapsedLower];
  if (aliasTarget) {
    const targetLower = aliasTarget.toLowerCase();
    const targetTokenKey = sortedTokenKey(aliasTarget);
    for (const r of records) {
      if (
        r.name.toLowerCase() === targetLower ||
        sortedTokenKey(r.name) === targetTokenKey
      ) {
        return {
          entry: r,
          matchedVia: "alias",
          queryName: query,
          displayMatchNote: `${query} -> ${r.name} (matched)`,
        };
      }
    }
  }

  // 3. Token match (order-independent, plural-stripped, stop-word-free, or space-collapsed)
  const qTokens = normalizeTokens(query);
  for (const r of records) {
    if (
      (sortedTokenKey(r.name) === queryTokenKey && queryTokenKey.length > 0) ||
      r.name.toLowerCase().replace(/\s+/g, "") === collapsedLower
    ) {
      return {
        entry: r,
        matchedVia: "token",
        queryName: query,
        displayMatchNote: `${query} -> ${r.name} (matched)`,
      };
    }
    if (r.itemName && sortedTokenKey(r.itemName) === queryTokenKey && queryTokenKey.length > 0) {
      return {
        entry: r,
        matchedVia: "token",
        queryName: query,
        displayMatchNote: `${query} -> ${r.name} (matched)`,
      };
    }
  }

  // Tight token subset match when unambiguous (handles branded names like "MyFitness Chocolate Peanut Butter High Protein")
  if (qTokens.length > 0) {
    const subsetHits = records.filter((r) => {
      const fullLabel = r.brand && !r.name.toLowerCase().includes(r.brand.toLowerCase()) ? `${r.brand} ${r.name}` : r.name;
      const rTokens = normalizeTokens(fullLabel);
      return qTokens.every((qt) => rTokens.includes(qt)) && rTokens.length - qTokens.length <= 6;
    });
    if (subsetHits.length === 1) {
      return {
        entry: subsetHits[0],
        matchedVia: "token",
        queryName: query,
        displayMatchNote: `${query} -> ${subsetHits[0].name} (matched)`,
      };
    }
  }

  // 4. Fuzzy match (Dice similarity >= 0.8)
  let bestScore = 0;
  let bestRecord: FoodRecord | null = null;
  for (const r of records) {
    const sName = diceSimilarity(lower, r.name.toLowerCase());
    const sTok = diceSimilarity(queryTokenKey, sortedTokenKey(r.name));
    const sItem = r.itemName ? diceSimilarity(lower, r.itemName.toLowerCase()) : 0;
    const score = Math.max(sName, sTok, sItem);
    if (score > bestScore) {
      bestScore = score;
      bestRecord = r;
    }
  }

  if (bestScore >= 0.8 && bestRecord) {
    return {
      entry: bestRecord,
      matchedVia: "fuzzy",
      queryName: query,
      displayMatchNote: `${query} -> ${bestRecord.name} (matched)`,
    };
  }

  return null;
}

async function fetchUserFoods(userId: string): Promise<FoodRecord[]> {
  const cacheKey = `${userId}:user_foods`;
  const cached = tableCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.rows;

  const supabase = await createSupabaseServerClient();

  const { count } = await supabase
    .from("user_foods")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId);

  if ((count ?? 0) === 0) {
    await supabase.rpc("copy_common_foods_for_user", { uid: userId });
  }

  const { data, error } = await supabase
    .from("user_foods")
    .select(
      "id, display_name, kcal_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, serving_g, serving_ml, kcal_per_piece, protein_per_piece, source, count_staple_protein"
    )
    .eq("user_id", userId);

  if (error) {
    console.error("[foodLookup] user_foods error:", error.message);
    return [];
  }

  const rows: FoodRecord[] = (data || []).map((r) => ({
    id: String(r.id),
    name: String(r.display_name),
    sourceTable: "user_foods",
    sourceType: (r.source as FoodSourceType) || "personal_default",
    kcalPer100g: r.kcal_per_100g != null ? Number(r.kcal_per_100g) : null,
    proteinPer100g: r.protein_per_100g != null ? Number(r.protein_per_100g) : null,
    carbsPer100g: r.carbs_per_100g != null ? Number(r.carbs_per_100g) : null,
    fatPer100g: r.fat_per_100g != null ? Number(r.fat_per_100g) : null,
    servingG: r.serving_g != null ? Number(r.serving_g) : null,
    servingMl: r.serving_ml != null ? Number(r.serving_ml) : null,
    kcalPerPiece: r.kcal_per_piece != null ? Number(r.kcal_per_piece) : null,
    proteinPerPiece: r.protein_per_piece != null ? Number(r.protein_per_piece) : null,
    countStapleProtein: Boolean(r.count_staple_protein),
  }));

  tableCache.set(cacheKey, { rows, expiresAt: Date.now() + CACHE_TTL_MS });
  return rows;
}

async function fetchSharedTable(
  userId: string,
  tableName: OutletTableName | "grocery_macros" | "protein_powders"
): Promise<FoodRecord[]> {
  const cacheKey = `${userId}:${tableName}`;
  const cached = tableCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.rows;

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from(tableName)
    .select(
      "id, name, item, brand, kcal_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g, serving_g"
    );

  if (error) {
    console.error(`[foodLookup] ${tableName} error:`, error.message);
    return [];
  }

  const sourceType: FoodSourceType =
    tableName === "grocery_macros"
      ? "grocery"
      : tableName === "protein_powders"
        ? "protein_powder"
        : "outlet";

  const rows: FoodRecord[] = (data || []).map((r) => ({
    id: String(r.id),
    name: String(r.name),
    itemName: r.item ? String(r.item) : null,
    brand: r.brand ? String(r.brand) : null,
    sourceTable: tableName,
    sourceType,
    kcalPer100g: r.kcal_per_100g != null ? Number(r.kcal_per_100g) : null,
    proteinPer100g: r.protein_per_100g != null ? Number(r.protein_per_100g) : null,
    carbsPer100g: r.carbs_per_100g != null ? Number(r.carbs_per_100g) : null,
    fatPer100g: r.fat_per_100g != null ? Number(r.fat_per_100g) : null,
    servingG: r.serving_g != null ? Number(r.serving_g) : null,
    servingMl: null,
    kcalPerPiece: null,
    proteinPerPiece: null,
    countStapleProtein: false,
  }));

  tableCache.set(cacheKey, { rows, expiresAt: Date.now() + CACHE_TTL_MS });
  return rows;
}

export async function lookupFoodItem(
  userId: string,
  rawQuery: string,
  options?: { preferredOutlet?: OutletTableName }
): Promise<LookupMatch | null> {
  // 1. If an outlet was explicitly selected (/outlet <Outlet>), search it first
  if (options?.preferredOutlet && OUTLET_TABLES.includes(options.preferredOutlet)) {
    const outletRows = await fetchSharedTable(userId, options.preferredOutlet);
    const hit = matchInRecords(outletRows, rawQuery);
    if (hit) return hit;
  }

  // 2. user_foods for current user
  const userRows = await fetchUserFoods(userId);
  const userHit = matchInRecords(userRows, rawQuery);
  if (userHit) return userHit;

  // 3. Fetch all outlet tables + grocery_macros + protein_powders in parallel, then match in fixed order
  const sharedOrder: Array<OutletTableName | "grocery_macros" | "protein_powders"> = [
    ...OUTLET_TABLES.filter((t) => t !== options?.preferredOutlet),
    "grocery_macros",
    "protein_powders",
  ];
  const allShared = await Promise.all(sharedOrder.map((t) => fetchSharedTable(userId, t)));
  for (const rows of allShared) {
    const hit = matchInRecords(rows, rawQuery);
    if (hit) return hit;
  }

  return null;
}

export async function getUserFoodsList(userId: string): Promise<FoodRecord[]> {
  return fetchUserFoods(userId);
}

export async function getSharedFoodTable(
  tableName: OutletTableName | "grocery_macros" | "protein_powders",
  userId = "shared"
): Promise<FoodRecord[]> {
  return fetchSharedTable(userId, tableName);
}

/**
 * Typo-tolerant search across grocery_macros, protein_powders, and outlets
 * for brand/product updates (e.g. "myfitness oeanut butter choclate high protien").
 */
export async function searchSharedTablesForBrandItem(
  rawQuery: string,
  userId = "shared"
): Promise<FoodRecord | null> {
  const query = String(rawQuery || "").trim();
  if (!query) return null;

  const tables: Array<OutletTableName | "grocery_macros" | "protein_powders"> = [
    "grocery_macros",
    "protein_powders",
    ...OUTLET_TABLES,
  ];
  const allGroups = await Promise.all(tables.map((t) => fetchSharedTable(userId, t).catch(() => [])));
  const allRecords = allGroups.flat();
  if (allRecords.length === 0) return null;

  const direct = matchInRecords(allRecords, query);
  if (direct) return direct.entry;

  const qTokens = normalizeTokens(query);
  const qLower = query.toLowerCase();
  let bestScore = 0;
  let bestRecord: FoodRecord | null = null;

  for (const r of allRecords) {
    const fullLabel =
      r.brand && !r.name.toLowerCase().includes(r.brand.toLowerCase())
        ? `${r.brand} ${r.name}`
        : r.name;
    const rTokens = normalizeTokens(fullLabel);
    if (rTokens.length === 0) continue;

    // Fuzzy token overlap: each query token gets best Dice similarity against any record token
    let tokenScoreSum = 0;
    for (const qt of qTokens) {
      let bestTok = 0;
      for (const rt of rTokens) {
        if (qt === rt) {
          bestTok = 1;
          break;
        }
        const sim = diceSimilarity(qt, rt);
        if (sim > bestTok) bestTok = sim;
      }
      if (bestTok >= 0.6) tokenScoreSum += bestTok;
    }

    const qCoverage = qTokens.length > 0 ? tokenScoreSum / qTokens.length : 0;
    const rCoverage = rTokens.length > 0 ? tokenScoreSum / Math.max(rTokens.length, qTokens.length) : 0;
    const wholeDice = diceSimilarity(qLower, fullLabel.toLowerCase());
    const score = 0.55 * qCoverage + 0.25 * rCoverage + 0.2 * wholeDice;

    if (score > bestScore) {
      bestScore = score;
      bestRecord = r;
    }
  }

  return bestScore >= 0.55 ? bestRecord : null;
}

function formatCompactRecord(r: FoodRecord): string {
  const label = r.brand && !r.name.toLowerCase().includes(r.brand.toLowerCase()) ? `${r.brand} ${r.name}` : r.name;
  if (r.kcalPerPiece != null || r.proteinPerPiece != null) {
    return `${label} (${r.kcalPerPiece ?? 0}kcal, ${r.proteinPerPiece ?? 0}gP/pc)`;
  }
  const basis = r.servingG ? `100g, srv ${r.servingG}g` : "100g";
  return `${label} (${r.kcalPer100g ?? 0}kcal, ${r.proteinPer100g ?? 0}gP/${basis})`;
}

/**
 * Builds a compact live snapshot of user_foods, grocery_macros, and protein_powders
 * for Macro-Chief's system prompt so the model can answer questions about them directly.
 */
export async function buildFoodDbPromptContext(
  userId?: string | null,
  options?: { isNewUserFirstChat?: boolean }
): Promise<string> {
  const cacheKey = userId || "anon";
  const [userFoods, groceries, powders] = await Promise.all([
    userId ? fetchUserFoods(userId).catch(() => []) : Promise.resolve([]),
    fetchSharedTable(cacheKey, "grocery_macros").catch(() => []),
    fetchSharedTable(cacheKey, "protein_powders").catch(() => []),
  ]);

  const sections: string[] = [
    "## Live Food Database Snapshot (from Supabase)",
    "You HAVE direct access to these tables below AND live Supabase tools (`list_food_database`, `search_food_database`, `upsert_personal_food`, `delete_personal_food`, `recalculate_meal_log`).",
    "When the user asks to view, search, add, update, swap, or delete items in their personal database (`user_foods`), groceries (`grocery_macros`), or protein powders (`protein_powders`), or recalculate a meal log after updating their DB, ALWAYS call the appropriate tool(s) first. Never claim you added/updated/deleted a food without actually calling `upsert_personal_food` or `delete_personal_food` and seeing `ok: true`.",
  ];

  if (options?.isNewUserFirstChat) {
    sections.push(
      "\n## New User First-Chat Onboarding (ACTIVE)",
      "This is the user's VERY FIRST chat and their personal database still only has the 27 default items. Handle this onboarding naturally in conversation:",
      `1. On their first message (whether 'hi', a greeting, or any other request), politely decline answering that message's request yet and ask: '${NEW_USER_ONBOARDING_PROMPT}'`,
      "2. If the user says no / declines, reply: 'Sorry, I need your personal database ready before I can calculate your macros.' and wait until they agree.",
      "3. Once the user agrees, ask them to enter the food items they consume daily.",
      "4. When they list their daily foods, if any match grocery or protein items (like peanut butter, oats, milk, ghee, protein/whey, etc.), ask follow-up brand questions (e.g., 'Which brand of oats do you use?', 'Which brand of protein powder do you use?', etc.).",
      "5. When they reply with brands, call `search_food_database` to find each brand in `grocery_macros` / `protein_powders` and call `upsert_personal_food` to save them into their personal `user_foods` database.",
      "6. After saving, show their updated personal database chart and add a helpful closing note: tell them to use `/Search` if they want to add any other food item, and `/outlet` to get macros from a specific food outlet."
    );
  }

  if (userFoods.length > 0) {
    const items = userFoods.slice(0, 80).map(formatCompactRecord).join("; ");
    const extra = userFoods.length > 80 ? ` (+${userFoods.length - 80} more)` : "";
    sections.push(`\n### Personal DB (user_foods, ${userFoods.length} items)\n${items}${extra}`);
  } else if (userId) {
    sections.push("\n### Personal DB (user_foods)\nCurrently empty.");
  }

  if (groceries.length > 0) {
    const items = groceries.slice(0, 80).map(formatCompactRecord).join("; ");
    const extra = groceries.length > 80 ? ` (+${groceries.length - 80} more)` : "";
    sections.push(`\n### Groceries DB (grocery_macros, ${groceries.length} items)\n${items}${extra}`);
  }

  if (powders.length > 0) {
    const items = powders.slice(0, 60).map(formatCompactRecord).join("; ");
    const extra = powders.length > 60 ? ` (+${powders.length - 60} more)` : "";
    sections.push(`\n### Protein Powders DB (protein_powders, ${powders.length} items)\n${items}${extra}`);
  }

  return sections.join("\n");
}
