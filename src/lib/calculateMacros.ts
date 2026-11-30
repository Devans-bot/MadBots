import {
  clearFoodLookupCache,
  computeRecordMacros,
  getUserFoodsList,
  lookupFoodItem,
  matchInRecords,
  sortedTokenKey,
  type FoodRecord,
  type OutletTableName,
} from "@/lib/foodLookup";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { callGroqGuarded } from "@/lib/groqGuard";

export interface ParsedItem {
  name: string;
  qty: number;
  unit: "g" | "ml" | "count" | "cal";
}

export interface ParsedMealLog {
  isNonMeal?: boolean;
  needsClarification?: boolean;
  clarificationQuestion?: string;
  usedMealLabels?: boolean;
  meals: { meal: number; items: ParsedItem[] }[];
}

export interface ComputedMealItem {
  meal: number;
  name: string;
  qty: number;
  unit: string;
  kcal: number;
  protein: number;
  carbs: number | null;
  fat: number | null;
  note: string;
}

export interface WebSearchFoodCandidate {
  name: string;
  kcalPer100g: number;
  proteinPer100g: number;
  carbsPer100g: number | null;
  fatPer100g: number | null;
  sourceUrl: string;
}

const WEB_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const webSearchCache = new Map<string, { candidate: WebSearchFoodCandidate | null; expiresAt: number }>();
const aiEstimateCache = new Map<string, { kcal: number; protein: number; expiresAt: number }>();

async function estimateUnknownItemWithGroq(
  item: ParsedItem,
  signal?: AbortSignal
): Promise<{ kcal: number; protein: number } | null> {
  const apiKey = process.env.GROQ_API_KEY_MACROS || process.env.GROQ_API_KEY;
  if (!apiKey) return null;

  const qty = Number(item.qty) || 1;
  const cacheKey = `${item.name.toLowerCase().trim()}:${qty}:${item.unit}`;
  const cached = aiEstimateCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return { kcal: cached.kcal, protein: cached.protein };
  }

  try {
    const qtyText = item.unit === "count" ? `${qty} piece(s)` : `${qty}${item.unit}`;
    const res = await callGroqGuarded({
      model: "openai/gpt-oss-20b",
      apiKey,
      body: {
        temperature: 0,
        max_tokens: 200,
        include_reasoning: false,
        reasoning_effort: "low",
        messages: [
          {
            role: "system",
            content:
              'Estimate realistic calories (kcal) and protein (grams) for the requested food and quantity. Reply with ONLY valid JSON: {"kcal":number,"protein":number}.',
          },
          { role: "user", content: `${qtyText} of ${item.name}` },
        ],
      },
      signal,
    });

    if (!res.ok) return null;
    const raw = String(res.data?.choices?.[0]?.message?.content || "");
    const jsonMatch = raw.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]) as { kcal?: unknown; protein?: unknown };
    const kcal = Number(parsed.kcal);
    const protein = Number(parsed.protein);
    if (!Number.isFinite(kcal) || kcal <= 0 || !Number.isFinite(protein) || protein < 0) {
      return null;
    }
    const out = { kcal: Math.round(kcal), protein: Math.round(protein * 10) / 10 };
    aiEstimateCache.set(cacheKey, { ...out, expiresAt: Date.now() + WEB_CACHE_TTL_MS });
    return out;
  } catch {
    return null;
  }
}

export function isOwnerUser(userId?: string | null): boolean {
  const ownerId = process.env.OWNER_USER_ID?.trim();
  return Boolean(ownerId && userId && userId === ownerId);
}

export function clearMacroDbCache(userId?: string): void {
  clearFoodLookupCache(userId);
}

const MEAL_LABEL_LINE_RE = /^\s*(?:breakfast|lunch|dinner|snacks?|meal\s*\d+)\s*(?:[:\-]\s*(.*)|$)/i;

export function hasExplicitMealLabels(rawText: string): boolean {
  return String(rawText || "")
    .split(/\r?\n/)
    .some((line) => MEAL_LABEL_LINE_RE.test(line));
}

export function dedupeMealItems(items: ParsedItem[]): ParsedItem[] {
  const byKey = new Map<string, ParsedItem>();
  for (const item of items) {
    const normName = sortedTokenKey(item.name) || item.name.toLowerCase().trim();
    const key = `${normName}:${item.unit}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.qty = Math.round((existing.qty + (Number(item.qty) || 0)) * 100) / 100;
    } else {
      byKey.set(key, { ...item });
    }
  }
  return Array.from(byKey.values());
}

export function normalizeParsedMealLog(parsed: ParsedMealLog, rawText?: string): ParsedMealLog {
  if (!Array.isArray(parsed.meals) || parsed.meals.length === 0) return parsed;
  const usedLabels = parsed.usedMealLabels ?? (rawText ? hasExplicitMealLabels(rawText) : parsed.meals.length > 1);
  if (!usedLabels) {
    const merged = dedupeMealItems(parsed.meals.flatMap((m) => m.items || []));
    return {
      ...parsed,
      usedMealLabels: false,
      meals: merged.length > 0 ? [{ meal: 1, items: merged }] : [],
    };
  }
  return {
    ...parsed,
    usedMealLabels: true,
    meals: parsed.meals.map((m, idx) => ({
      meal: m.meal ?? idx + 1,
      items: dedupeMealItems(m.items || []),
    })),
  };
}

/**
 * Deterministic code parser for meal logs before calling any LLM.
 * Handles "name qty unit" and "qty unit name" patterns separated by spaces, commas, "and", or newlines.
 * Returns null if the text is a sentence/question or cannot be split confidently.
 */
export function parseMealLogDeterministic(rawText: string): ParsedMealLog | null {
  const text = String(rawText || "").trim();
  if (!text) return null;

  // Skip sentences, questions, follow-up edit instructions, conversational prefixes, and household volume words
  if (
    text.startsWith("/") ||
    text.includes("?") ||
    /^(hi|hello|hey|thanks|thank you|who|what|why|how|when|where|can you|please|explain|describe|show|list|make it|change|update|increase|decrease|reduce|remove|delete|replace|set|edit|actually|instead|i meant|i mean|calc\w*\s+macros|track|find|give)\b/i.test(
      text
    ) ||
    /\b(in total|for the day|instead of|from \d+|cup|cups|bowl|bowls|glass|glasses|tbsp|tsp|plate|plates)\b/i.test(text)
  ) {
    return null;
  }

  // One message is one meal unless explicit meal label lines are present (breakfast, lunch, dinner, snack, meal 2)
  const usedMealLabels = hasExplicitMealLabels(text);
  let blocks: string[];
  if (!usedMealLabels) {
    blocks = [text];
  } else {
    blocks = [];
    let currentLines: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const labelMatch = line.match(MEAL_LABEL_LINE_RE);
      if (labelMatch) {
        if (currentLines.length > 0) {
          blocks.push(currentLines.join("\n").trim());
          currentLines = [];
        }
        const rest = (labelMatch[1] || "").trim();
        if (rest) currentLines.push(rest);
      } else if (line.trim()) {
        currentLines.push(line);
      }
    }
    if (currentLines.length > 0) {
      blocks.push(currentLines.join("\n").trim());
    }
    blocks = blocks.filter(Boolean);
  }

  const meals: { meal: number; items: ParsedItem[] }[] = [];

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const block = blocks[bIdx].trim();
    if (!block) continue;

    const unitRe = "(?:gm|gms|g|grams|gram|ml|l|pcs|pc|piece|pieces|egg|eggs|scoop|scoops|count|kcal|cals|cal)";
    const items: ParsedItem[] = [];

    // Parse line by line so one line's pattern never bleeds into the next line
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine
        .replace(/,/g, " ")
        .replace(/\s+&\s+|\s+and\s+/gi, " ")
        .trim();
      if (!line) continue;

      const tokenStream = line.split(/\s+/);
      let i = 0;
      let lineDirection: "leading" | "trailing" | null = null;

      while (i < tokenStream.length) {
        // Case A: starts with number (e.g., "15gm white bread", "100g oats", "1 classic zinger burger")
        const leadingNumMatch = tokenStream[i].match(new RegExp(`^(\\d+(?:\\.\\d+)?)(${unitRe})?$`, "i"));
        if (leadingNumMatch) {
          if (lineDirection === "trailing") return null;
          lineDirection = "leading";
          const qty = parseFloat(leadingNumMatch[1]);
          let unitToken = leadingNumMatch[2] || "";
          i++;
          if (!unitToken && i < tokenStream.length && new RegExp(`^${unitRe}$`, "i").test(tokenStream[i])) {
            unitToken = tokenStream[i];
            i++;
          }
          const nameTokens: string[] = [];
          while (i < tokenStream.length && !/^\d+(?:\.\d+)?/.test(tokenStream[i])) {
            nameTokens.push(tokenStream[i]);
            i++;
          }
          if (nameTokens.length === 0) return null;
          items.push({
            name: nameTokens.join(" "),
            qty,
            unit: mapUnitToken(unitToken),
          });
          continue;
        }

        // Case B: <name tokens...> <qty><unit?>
        if (lineDirection === "leading") return null;
        lineDirection = "trailing";
        const nameTokens: string[] = [];
        while (i < tokenStream.length && !/^\d+(?:\.\d+)?/.test(tokenStream[i])) {
          nameTokens.push(tokenStream[i]);
          i++;
        }
        if (nameTokens.length === 0 || i >= tokenStream.length) {
          return null; // Unpaired trailing words -> let Groq parser handle
        }

        const trailingNumMatch = tokenStream[i].match(new RegExp(`^(\\d+(?:\\.\\d+)?)(${unitRe})?$`, "i"));
        if (!trailingNumMatch) return null;

        const qty = parseFloat(trailingNumMatch[1]);
        let unitToken = trailingNumMatch[2] || "";
        i++;
        if (!unitToken && i < tokenStream.length && new RegExp(`^${unitRe}$`, "i").test(tokenStream[i])) {
          unitToken = tokenStream[i];
          i++;
        }

        items.push({
          name: nameTokens.join(" "),
          qty,
          unit: mapUnitToken(unitToken),
        });
      }
    }

    const dedupedItems = dedupeMealItems(items);
    if (dedupedItems.length === 0) return null;
    meals.push({ meal: bIdx + 1, items: dedupedItems });
  }

  if (meals.length === 0) return null;
  return { isNonMeal: false, usedMealLabels, meals };
}

function mapUnitToken(rawUnit: string): "g" | "ml" | "count" | "cal" {
  const u = rawUnit.toLowerCase();
  if (u === "ml" || u === "l") return "ml";
  if (u === "g" || u === "gm" || u === "gms" || u === "gram" || u === "grams") return "g";
  if (u === "cal" || u === "cals" || u === "kcal") return "cal";
  return "count";
}

export async function searchOpenFoodFactsCached(
  rawQuery: string,
  signal?: AbortSignal
): Promise<WebSearchFoodCandidate | null> {
  const key = String(rawQuery || "").toLowerCase().trim();
  if (!key) return null;

  const cached = webSearchCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.candidate;
  }

  try {
    const headers = { "User-Agent": "MaDbotS/3.0 (madbots.local)" };
    const timeoutSignal = AbortSignal.timeout(8000);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const endpoints = [
      `https://search.openfoodfacts.org/search?q=${encodeURIComponent(key)}&page_size=5&fields=product_name,code,nutriments`,
      `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(
        key
      )}&search_simple=1&action=process&json=1&page_size=5`,
    ];

    for (const url of endpoints) {
      const res = await fetch(url, { headers, signal: reqSignal }).catch(() => null);
      if (!res || !res.ok) continue;

      const data = (await res.json().catch(() => null)) as {
        hits?: Array<{
          product_name?: string;
          code?: string;
          nutriments?: Record<string, number | undefined>;
        }>;
        products?: Array<{
          product_name?: string;
          code?: string;
          nutriments?: Record<string, number | undefined>;
        }>;
      } | null;

      const list = data?.hits || data?.products || [];
      for (const p of list) {
        const n = p.nutriments || {};
        const kcal = Number(n["energy-kcal_100g"] ?? n["energy-kcal"]);
        const prot = Number(n["proteins_100g"] ?? n["proteins"]);
        if (Number.isFinite(kcal) && kcal > 0 && Number.isFinite(prot)) {
          const candidate: WebSearchFoodCandidate = {
            name: String(p.product_name || rawQuery)
              .replace(/<[^>]*>/g, "")
              .trim()
              .slice(0, 60),
            kcalPer100g: Math.round(kcal * 10) / 10,
            proteinPer100g: Math.round(prot * 10) / 10,
            carbsPer100g:
              n["carbohydrates_100g"] != null ? Math.round(Number(n["carbohydrates_100g"]) * 10) / 10 : null,
            fatPer100g: n["fat_100g"] != null ? Math.round(Number(n["fat_100g"]) * 10) / 10 : null,
            sourceUrl: p.code
              ? `https://world.openfoodfacts.org/product/${encodeURIComponent(p.code)}`
              : "https://world.openfoodfacts.org",
          };
          webSearchCache.set(key, { candidate, expiresAt: Date.now() + WEB_CACHE_TTL_MS });
          return candidate;
        }
      }
    }

    webSearchCache.set(key, { candidate: null, expiresAt: Date.now() + WEB_CACHE_TTL_MS });
    return null;
  } catch {
    return null;
  }
}

export async function ensureUserFoodsSeeded(userId: string): Promise<void> {
  const supabase = await createSupabaseServerClient();
  const { count } = await supabase
    .from("user_foods")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId);
  if ((count ?? 0) === 0) {
    await supabase.rpc("copy_common_foods_for_user", { uid: userId });
  }
}

export async function loadUserFoodsDb(userId: string): Promise<Map<string, FoodRecord>> {
  return loadDatabases(userId);
}

export function findFoodMatch(db: Map<string, FoodRecord>, rawName: string): FoodRecord | undefined {
  return matchInRecords(Array.from(db.values()), rawName)?.entry;
}

export function computeItemMacros(entry: FoodRecord, qty: number, unit: string) {
  const safeUnit: "g" | "ml" | "count" =
    unit === "ml" ? "ml" : unit === "count" ? "count" : "g";
  const res = computeRecordMacros(entry, qty, safeUnit);
  return {
    kcal: res.kcal,
    protein: res.protein,
    carbs: res.carbs,
    fat: res.fat,
    note: res.zeroedProtein ? "Protein excluded per rule" : entry.sourceType,
  };
}

export async function loadDatabases(userId?: string | null): Promise<Map<string, FoodRecord>> {
  const map = new Map<string, FoodRecord>();
  if (!userId) return map;
  const rows = await getUserFoodsList(userId);
  for (const r of rows) {
    map.set(r.name.toLowerCase(), r);
  }
  return map;
}

export async function calculateMeals(
  parsed: ParsedMealLog,
  userId?: string | null,
  options?: {
    preferredOutlet?: OutletTableName;
    enableAutoSearch?: boolean;
    enableAiEstimate?: boolean;
    onFoundAny?: () => void;
    onAutoSearchStart?: () => void;
    onAutoSearchDone?: () => void;
    signal?: AbortSignal;
  }
) {
  const rows: string[] = [];
  const notFoundItems: ParsedItem[] = [];
  const webAddedItems: Array<{ item: ParsedItem; candidate: WebSearchFoodCandidate }> = [];
  const fuzzyNotes: string[] = [];
  const items: ComputedMealItem[] = [];
  const multiMeal = (parsed.meals?.length ?? 0) > 1 && parsed.usedMealLabels !== false;

  let totalKcal = 0;
  let totalProtein = 0;
  let foundNotified = false;
  let autoSearchNotified = false;
  let autoSearchCount = 0;

  // First pass: look up every item in user_foods -> outlets -> grocery -> protein_powders
  const pendingAutoSearch: Array<{ meal: number; item: ParsedItem }> = [];

  const calNotes: string[] = [];
  const summaryBullets: string[] = [];

  for (const group of parsed.meals || []) {
    for (const item of group.items || []) {
      if (item.unit === "cal") {
        if (!foundNotified) {
          foundNotified = true;
          options?.onFoundAny?.();
        }
        const qty = Number(item.qty) || 0;
        totalKcal += qty;
        const displayName = multiMeal ? `Meal ${group.meal}: ${item.name}` : item.name;
        const note = "User provided cal";
        items.push({
          meal: group.meal,
          name: item.name,
          qty,
          unit: "cal",
          kcal: Math.round(qty * 100) / 100,
          protein: 0,
          carbs: null,
          fat: null,
          note,
        });
        rows.push(`| ${displayName} | — | ${Math.round(qty)} | 0g* |`);
        calNotes.push(`${item.name} counted as ${Math.round(qty)} kcal; protein not included because unspecified.`);
        continue;
      }

      const match = userId
        ? await lookupFoodItem(userId, item.name, { preferredOutlet: options?.preferredOutlet })
        : null;

      if (!match) {
        pendingAutoSearch.push({ meal: group.meal, item });
        continue;
      }

      if (!foundNotified) {
        foundNotified = true;
        options?.onFoundAny?.();
      }

      if (match.displayMatchNote) {
        fuzzyNotes.push(match.displayMatchNote);
      }

      const qty = Number(item.qty) || 1;
      const calc = computeRecordMacros(match.entry, qty, item.unit);

      totalKcal += calc.kcal;
      totalProtein += calc.protein;

      const kcalFormatted = Math.round(calc.kcal);
      const proteinFormatted = Number.isInteger(Number(calc.protein.toFixed(1)))
        ? String(Math.round(calc.protein))
        : calc.protein.toFixed(1);
      const qtyCell = item.unit === "count" ? String(qty) : `${qty}${item.unit}`;
      const displayName = multiMeal ? `Meal ${group.meal}: ${match.entry.name}` : match.entry.name;
      const note = calc.zeroedProtein
        ? "Protein excluded per rule"
        : match.displayMatchNote
          ? match.displayMatchNote
          : match.entry.sourceType;

      items.push({
        meal: group.meal,
        name: match.entry.name,
        qty,
        unit: item.unit,
        kcal: Math.round(calc.kcal * 100) / 100,
        protein: Math.round(calc.protein * 100) / 100,
        carbs: calc.carbs != null ? Math.round(calc.carbs * 100) / 100 : null,
        fat: calc.fat != null ? Math.round(calc.fat * 100) / 100 : null,
        note,
      });

      rows.push(
        `| ${displayName} | ${qtyCell} | ${kcalFormatted} | ${proteinFormatted}g |`
      );
      summaryBullets.push(
        `- ${displayName}: ${qtyCell}${calc.zeroedProtein ? " (protein excluded)" : ""}`
      );
    }
  }

  // Second pass: automatic OpenFoodFacts web search (up to 3 per message)
  if (pendingAutoSearch.length > 0 && options?.enableAutoSearch !== false) {
    for (const pending of pendingAutoSearch) {
      if (autoSearchCount >= 3) {
        notFoundItems.push(pending.item);
        continue;
      }

      if (!autoSearchNotified) {
        autoSearchNotified = true;
        options?.onAutoSearchStart?.();
      }

      autoSearchCount++;
      const candidate = await searchOpenFoodFactsCached(pending.item.name, options?.signal);

      if (!candidate) {
        if (options?.enableAiEstimate !== false) {
          const est = await estimateUnknownItemWithGroq(pending.item, options?.signal);
          if (est) {
            const qty = Number(pending.item.qty) || 1;
            const qtyCell = pending.item.unit === "count" ? String(qty) : `${qty}${pending.item.unit}`;
            const displayName = multiMeal ? `Meal ${pending.meal}: ${pending.item.name}` : pending.item.name;
            totalKcal += est.kcal;
            totalProtein += est.protein;
            const proteinFormatted = Number.isInteger(Number(est.protein.toFixed(1)))
              ? String(Math.round(est.protein))
              : est.protein.toFixed(1);
            items.push({
              meal: pending.meal,
              name: pending.item.name,
              qty,
              unit: pending.item.unit,
              kcal: est.kcal,
              protein: est.protein,
              carbs: null,
              fat: null,
              note: "AI estimate (assumed)",
            });
            rows.push(`| ${displayName} | ${qtyCell} | ${est.kcal} | ${proteinFormatted}g |`);
            calNotes.push(`${pending.item.name}: assumed ~${est.kcal} kcal, ${proteinFormatted}g protein (not in DB).`);
            continue;
          }
        }
        notFoundItems.push(pending.item);
        continue;
      }

      const qty = Number(pending.item.qty) || 1;
      const mult = pending.item.unit === "count" ? qty : qty / 100;
      const kcal = candidate.kcalPer100g * mult;
      const protein = candidate.proteinPer100g * mult;

      totalKcal += kcal;
      totalProtein += protein;

      const kcalFormatted = Math.round(kcal);
      const proteinFormatted = Number.isInteger(Number(protein.toFixed(1)))
        ? String(Math.round(protein))
        : protein.toFixed(1);
      const qtyCell = pending.item.unit === "count" ? String(qty) : `${qty}${pending.item.unit}`;
      const displayName = multiMeal ? `Meal ${pending.meal}: ${candidate.name}` : candidate.name;
      const note = "Web estimate (not verified)";

      webAddedItems.push({ item: pending.item, candidate });
      items.push({
        meal: pending.meal,
        name: candidate.name,
        qty,
        unit: pending.item.unit,
        kcal: Math.round(kcal * 100) / 100,
        protein: Math.round(protein * 100) / 100,
        carbs: candidate.carbsPer100g != null ? Math.round(candidate.carbsPer100g * mult * 100) / 100 : null,
        fat: candidate.fatPer100g != null ? Math.round(candidate.fatPer100g * mult * 100) / 100 : null,
        note,
      });

      rows.push(
        `| ${displayName} | ${qtyCell} | ${kcalFormatted} | ${proteinFormatted}g |`
      );
      summaryBullets.push(`- ${displayName}: ${qtyCell} (web estimate, not verified)`);
    }
    if (webAddedItems.length > 0) {
      options?.onAutoSearchDone?.();
    }
  } else {
    for (const p of pendingAutoSearch) {
      notFoundItems.push(p.item);
    }
  }

  if (items.length === 0 && notFoundItems.length > 0) {
    const missingList = notFoundItems.map((u) => `- **${u.name}** (not found)`).join("\n");
    return {
      markdown: `### Missing Items\n${missingList}\n\nCould not find nutrition data for these items.`,
      unmatched: notFoundItems,
      items,
      webAddedItems,
      hasTotal: false,
    };
  }

  if (items.length === 0) {
    return { markdown: "", unmatched: notFoundItems, items, webAddedItems, hasTotal: false };
  }

  const finalKcal = Math.round(totalKcal).toLocaleString("en-US");
  const finalProtein = Number.isInteger(Number(totalProtein.toFixed(1)))
    ? String(Math.round(totalProtein))
    : totalProtein.toFixed(1);

  const isOutletLookup = Boolean(options?.preferredOutlet);
  const greetings = [
    "Locked in, bro — here's your macro breakdown 😎",
    "Got you, bro — tallied up your numbers 😄",
    "Clean log, bro — here's how your macros stack up 😊",
    "All weighed up, bro — here's your breakdown 😁",
  ];
  const greeting = greetings[(items.length + Math.round(totalKcal)) % greetings.length];

  let goalLine: string | null = null;
  if (!isOutletLookup && userId) {
    try {
      const supabase = await createSupabaseServerClient();
      if (supabase) {
        const { data: goalRow } = await supabase
          .from("meal_plans")
          .select("target_kcal, total_kcal")
          .eq("user_id", userId)
          .eq("name", "Daily Macros Goal")
          .eq("is_active", true)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (goalRow?.target_kcal != null && goalRow?.total_kcal != null) {
          const kcalGoal = Number(goalRow.target_kcal);
          const proteinGoal = Number(goalRow.total_kcal);
          const calDiff = Math.round(kcalGoal - totalKcal);
          const protDiff = Math.round((proteinGoal - totalProtein) * 10) / 10;

          if (calDiff >= 0 && protDiff >= 0) {
            goalLine = `${calDiff.toLocaleString("en-US")} cal, ${protDiff}g protein left to complete your goal 😄`;
          } else if (calDiff < 0 && protDiff < 0) {
            goalLine = `You are over by ${Math.abs(calDiff).toLocaleString("en-US")} cal and ${Math.abs(protDiff)}g protein 😅`;
          } else {
            const calPart =
              calDiff >= 0
                ? `${calDiff.toLocaleString("en-US")} cal left`
                : `over by ${Math.abs(calDiff).toLocaleString("en-US")} cal`;
            const protPart =
              protDiff >= 0
                ? `${protDiff}g protein left`
                : `over by ${Math.abs(protDiff)}g protein`;
            goalLine = `${calPart}, ${protPart} (goal: ${kcalGoal.toLocaleString("en-US")} cal, ${proteinGoal}g protein) 😊`;
          }
        }
      }
    } catch {
      // ignore goal lookup error
    }
  }

  const lines: string[] = [];
  if (isOutletLookup) {
    if (notFoundItems.length > 0) {
      lines.push(
        `**Partial total (excludes missing items):** **${finalKcal}** Calories (kcal) · **${finalProtein}g** Protein`,
        ""
      );
    } else {
      lines.push(`**Total:** **${finalKcal}** Calories (kcal) · **${finalProtein}g** Protein`, "");
    }
  } else {
    lines.push(greeting, "");
    if (notFoundItems.length > 0) {
      lines.push(
        `**Partial total (excludes missing items):** **${finalKcal}** Calories (kcal) · **${finalProtein}g** Protein`,
        ...(goalLine ? [goalLine] : []),
        ""
      );
    } else {
      lines.push(
        `**Total Macros:** **${finalKcal}** Calories (kcal) · **${finalProtein}g** Protein`,
        ...(goalLine ? [goalLine] : []),
        ""
      );
    }
  }

  lines.push(
    "| Food item | Quantity | Calories | Protein |",
    "| :--- | :--- | :--- | :--- |",
    ...rows
  );

  if (notFoundItems.length > 0) {
    lines.push("", "**Not found (excluded from total):** " + notFoundItems.map((u) => u.name).join(", "));
  }

  if (calNotes.length > 0) {
    lines.push("", `*${calNotes.join(" ")}*`);
  }

  if (webAddedItems.length > 0) {
    lines.push("");
    for (const w of webAddedItems) {
      lines.push(`Want me to add ${w.item.name} to your database?`);
    }
  }

  return {
    markdown: lines.join("\n"),
    unmatched: notFoundItems,
    items,
    webAddedItems,
    hasTotal: notFoundItems.length === 0,
  };
}
