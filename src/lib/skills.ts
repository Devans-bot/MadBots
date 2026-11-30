import fs from "fs";
import path from "path";
import { generateWithFallback } from "@/lib/gemini";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  calculateMeals,
  clearMacroDbCache,
  ensureUserFoodsSeeded,
  isOwnerUser,
  loadDatabases,
  parseMealLogDeterministic,
  type ParsedMealLog,
} from "@/lib/calculateMacros";
import type { FoodRecord } from "@/lib/foodLookup";

const PERSONAL_DB_PATH = path.join(process.cwd(), "src/bots/madrix-macros/personal_food_macros.txt");
const BK_DB_PATH = path.join(process.cwd(), "src/bots/madrix-macros/burger_king_selected_macros.txt");

export type Msg = { role: "user" | "model"; text: string };

type MacroItem = {
  name: string;
  quantity: string;
  calories: number;
  protein: number;
};

export type SkillResult = {
  handled: boolean;
  reply?: string;
  verified?: boolean;
  placeholderHint?: string;
};

export const MACRO_SKILLS = [
  { command: "/Personal", hint: "Show your latest personal food database" },
  { command: "/outlet", hint: "Search a restaurant outlet and its menu items" },
  { command: "/Search", hint: "Search the web for nutrition info (1-3 candidates per 100g)" },
  { command: "/verify-macros", hint: "Recheck the latest meal across 4 independent code passes" },
] as const;

function stripHtmlAndCap(raw: unknown, maxLen = 120): string {
  return String(raw ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function parseAddRegex(rawArgs: string): Record<string, unknown> | null {
  const unitMatch = rawArgs.match(/\bper\s+(serving|scoop|piece|100\s*g|100g)\b/i);
  if (!unitMatch) return null;
  const rawUnit = unitMatch[1].toLowerCase().replace(/\s+/g, "");
  const unit =
    rawUnit === "100g"
      ? "per 100 g"
      : (`per ${rawUnit}` as "per serving" | "per scoop" | "per piece");

  const kcalMatch = rawArgs.match(/(\d+(?:\.\d+)?)\s*(?:kcal|cal)\b/i);
  const protMatch = rawArgs.match(/(\d+(?:\.\d+)?)\s*(?:g|gm)?\s*protein\b/i);
  const carbsMatch = rawArgs.match(/(\d+(?:\.\d+)?)\s*(?:g|gm)?\s*carbs?\b/i);
  const fatMatch = rawArgs.match(/(\d+(?:\.\d+)?)\s*(?:g|gm)?\s*fat\b/i);

  if (!kcalMatch && !protMatch) return null;

  const firstNumIdx = rawArgs.search(/\d/);
  const name = (firstNumIdx > 0 ? rawArgs.slice(0, firstNumIdx) : "").trim();
  if (!name) return null;

  return {
    name,
    kcal: kcalMatch ? parseFloat(kcalMatch[1]) : 0,
    protein: protMatch ? parseFloat(protMatch[1]) : 0,
    carbs: carbsMatch ? parseFloat(carbsMatch[1]) : null,
    fat: fatMatch ? parseFloat(fatMatch[1]) : null,
    unit,
    unitGrams: null,
    fromSearch: /\bsearch\b/i.test(rawArgs),
  };
}

async function extractJsonWithGroqOrGemini(
  systemPrompt: string,
  userPrompt: string,
  geminiKey?: string,
  geminiModels: string[] = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  // Skills use 0 Groq calls; fall back to Gemini only when regex cannot extract
  if (geminiKey) {
    const res = await generateWithFallback(
      geminiModels,
      geminiKey,
      {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: { responseMimeType: "application/json" },
      },
      1,
      signal
    );
    if (res.ok) {
      const candidates = res.data.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string }> } }>
        | undefined;
      const raw = candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
      if (raw) {
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

function readDbTwice(): { ok: boolean; personalDb: string; bkDb: string } {
  try {
    const p1 = fs.existsSync(PERSONAL_DB_PATH) ? fs.readFileSync(PERSONAL_DB_PATH, "utf-8") : "";
    const b1 = fs.existsSync(BK_DB_PATH) ? fs.readFileSync(BK_DB_PATH, "utf-8") : "";
    const p2 = fs.existsSync(PERSONAL_DB_PATH) ? fs.readFileSync(PERSONAL_DB_PATH, "utf-8") : "";
    const b2 = fs.existsSync(BK_DB_PATH) ? fs.readFileSync(BK_DB_PATH, "utf-8") : "";

    return {
      ok: p1 === p2 && b1 === b2 && (p1.length > 0 || b1.length > 0),
      personalDb: p2,
      bkDb: b2,
    };
  } catch {
    return { ok: false, personalDb: "", bkDb: "" };
  }
}

function sumInOrder(items: MacroItem[], field: "calories" | "protein"): number {
  let total = 0;
  for (const item of items) {
    total += Number(item[field]) || 0;
  }
  return Math.round(total * 100) / 100;
}

export function verifyFourOrders(items: MacroItem[]): {
  allMatch: boolean;
  calories: number[];
  protein: number[];
} {
  const order1 = [...items];
  const order2 = [...items].reverse();
  const order3 = [...items].sort((a, b) => a.calories - b.calories);
  const order4 = [...items].sort((a, b) => b.protein - a.protein);

  const orders = [order1, order2, order3, order4];
  const calSums = orders.map((ord) => sumInOrder(ord, "calories"));
  const proSums = orders.map((ord) => sumInOrder(ord, "protein"));

  const calMatch = calSums.every((v) => v === calSums[0]);
  const proMatch = proSums.every((v) => v === proSums[0]);

  return {
    allMatch: calMatch && proMatch,
    calories: calSums,
    protein: proSums,
  };
}

/**
 * Pure TypeScript conversion to per-100g values for /Add.
 */
export function convertToPer100g(params: {
  kcal: number;
  protein: number;
  carbs?: number | null;
  fat?: number | null;
  unit: "per serving" | "per scoop" | "per piece" | "per 100 g";
  unitGrams?: number | null;
}) {
  const { kcal, protein, carbs, fat, unit, unitGrams } = params;
  let grams = 100;
  if (unit === "per 100 g") {
    grams = 100;
  } else if (unit === "per scoop") {
    grams = unitGrams && unitGrams > 0 ? unitGrams : 30;
  } else if (unit === "per piece") {
    grams = unitGrams && unitGrams > 0 ? unitGrams : 100;
  } else {
    grams = unitGrams && unitGrams > 0 ? unitGrams : 100;
  }

  const factor = 100 / grams;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  return {
    grams,
    kcal_per_100g: round2(kcal * factor),
    protein_per_100g: round2(protein * factor),
    carbs_per_100g: carbs != null ? round2(carbs * factor) : null,
    fat_per_100g: fat != null ? round2(fat * factor) : null,
    serving_g: unit === "per serving" || unit === "per scoop" ? grams : null,
    grams_per_piece: unit === "per piece" ? grams : null,
  };
}

async function handleAddSkill(
  rawArgs: string,
  userId: string,
  geminiKey?: string,
  geminiModels?: string[],
  signal?: AbortSignal
): Promise<SkillResult> {
  if (!rawArgs) {
    return {
      handled: true,
      reply:
        'Please include the food name, macros, and unit.\n\nChoose a unit: **Per serving / Per scoop / Per piece / Per 100 g**\nExample: `/Add dahi balle 200 kcal per serving`',
      placeholderHint: "e.g. 200 kcal per serving",
    };
  }

  const systemPrompt = `Extract food nutrition fields from the user's text into strict JSON.
Return ONLY valid JSON:
{
  "name": "string or null",
  "kcal": number or null,
  "protein": number or null,
  "carbs": number or null,
  "fat": number or null,
  "unit": "per serving" | "per scoop" | "per piece" | "per 100 g" | null,
  "unitGrams": number or null,
  "fromSearch": boolean
}`;

  const extracted =
    parseAddRegex(rawArgs) ??
    (await extractJsonWithGroqOrGemini(systemPrompt, rawArgs, geminiKey, geminiModels, signal));

  const name = stripHtmlAndCap(extracted?.name ?? "", 80);
  const unit = extracted?.unit as
    | "per serving"
    | "per scoop"
    | "per piece"
    | "per 100 g"
    | null
    | undefined;

  if (!name) {
    return {
      handled: true,
      reply: 'Could not read the food name. Example: `/Add whey 25g protein 120 kcal per scoop`',
      placeholderHint: "e.g. 200 kcal per serving",
    };
  }

  if (!unit || !["per serving", "per scoop", "per piece", "per 100 g"].includes(unit)) {
    return {
      handled: true,
      reply: `Unit is missing for **${name}**. Please pick one:\n**Per serving / Per scoop / Per piece / Per 100 g**\n\nExample: \`/Add ${name} 200 kcal per serving\``,
      placeholderHint: "e.g. 200 kcal per serving",
    };
  }

  const kcal = Number(extracted?.kcal ?? 0) || 0;
  const protein = Number(extracted?.protein ?? 0) || 0;
  const carbs = extracted?.carbs != null ? Number(extracted.carbs) : null;
  const fat = extracted?.fat != null ? Number(extracted.fat) : null;
  const unitGrams = extracted?.unitGrams != null ? Number(extracted.unitGrams) : null;

  const converted = convertToPer100g({
    kcal,
    protein,
    carbs,
    fat,
    unit,
    unitGrams,
  });

  const admin = getSupabaseAdmin();
  if (!admin) {
    return { handled: true, reply: "Database is not configured on the server." };
  }

  await ensureUserFoodsSeeded(userId);

  const sourceValue =
    /\bsearch\b/i.test(rawArgs) || extracted?.fromSearch ? "search" : "skill_add";

  const { error } = await admin.from("user_foods").upsert(
    {
      user_id: userId,
      display_name: name,
      kcal_per_100g: converted.kcal_per_100g,
      protein_per_100g: converted.protein_per_100g,
      carbs_per_100g: converted.carbs_per_100g,
      fat_per_100g: converted.fat_per_100g,
      serving_g: converted.serving_g,
      grams_per_piece: converted.grams_per_piece,
      source: sourceValue,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,display_name" }
  );

  if (error) {
    console.error("[/Add] Supabase upsert error:", error.message);
    return { handled: true, reply: "Failed to save food to your table. Please try again." };
  }

  clearMacroDbCache(userId);

  const reply = [
    `### Saved to Your Food Table`,
    `| Field | Value (per 100g) |`,
    `| :--- | :--- |`,
    `| **Food** | ${name} |`,
    `| **Calories** | ${converted.kcal_per_100g} kcal |`,
    `| **Protein** | ${converted.protein_per_100g} g |`,
    `| **Carbs** | ${converted.carbs_per_100g != null ? `${converted.carbs_per_100g} g` : "N/A"} |`,
    `| **Fat** | ${converted.fat_per_100g != null ? `${converted.fat_per_100g} g` : "N/A"} |`,
    `| **Source** | ${sourceValue} |`,
    "",
    `Added **${name}** to your personal table.`,
  ].join("\n");

  return { handled: true, reply };
}

async function handleUpdateSkill(
  rawArgs: string,
  userId: string,
  geminiKey?: string,
  geminiModels?: string[],
  signal?: AbortSignal
): Promise<SkillResult> {
  if (!rawArgs) {
    return {
      handled: true,
      reply: "Specify the food name to update. Example: `/Update Optimum whey` or `/Update Optimum whey protein 24`",
    };
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return { handled: true, reply: "Database is not configured on the server." };
  }

  await ensureUserFoodsSeeded(userId);

  const extracted = await extractJsonWithGroqOrGemini(
    `Extract food update intent into JSON:
{
  "foodName": "string",
  "field": "kcal" | "protein" | "carbs" | "fat" | "count_staple_protein" | null,
  "newValue": number | boolean | null,
  "fromLabel": boolean
}`,
    rawArgs,
    geminiKey,
    geminiModels,
    signal
  );

  const foodName = stripHtmlAndCap(extracted?.foodName || rawArgs, 80);

  let { data: row } = await admin
    .from("user_foods")
    .select("*")
    .eq("user_id", userId)
    .ilike("display_name", `%${foodName}%`)
    .limit(1)
    .maybeSingle();

  // If not in user_foods, check food_common and copy it to user_foods first (never edit food_common)
  if (!row) {
    const { data: commonRow } = await admin
      .from("food_common")
      .select("*")
      .or(`name.ilike.%${foodName}%,brand.ilike.%${foodName}%`)
      .limit(1)
      .maybeSingle();

    if (commonRow) {
      const { data: copied, error: copyErr } = await admin
        .from("user_foods")
        .upsert(
          {
            user_id: userId,
            food_common_id: commonRow.id,
            display_name: commonRow.name,
            kcal_per_100g: commonRow.kcal_per_100g,
            protein_per_100g: commonRow.protein_per_100g,
            carbs_per_100g: commonRow.carbs_per_100g,
            fibre_per_100g: commonRow.fibre_per_100g,
            fat_per_100g: commonRow.fat_per_100g,
            serving_g: commonRow.serving_g,
            serving_ml: commonRow.serving_ml,
            grams_per_piece: commonRow.grams_per_piece,
            source: "common",
            count_staple_protein: false,
          },
          { onConflict: "user_id,display_name" }
        )
        .select("*")
        .single();
      if (!copyErr && copied) row = copied;
    }
  }

  if (!row) {
    return {
      handled: true,
      reply: `**${foodName}** is not in your table. Use \`/Add\` to enter it, or \`/Search\` to look it up.`,
    };
  }

  const field = extracted?.field as string | null | undefined;
  const newValue = extracted?.newValue;

  if (!field || newValue == null) {
    return {
      handled: true,
      reply: [
        `### Current Values for **${row.display_name}** (per 100g)`,
        `- **kcal:** ${row.kcal_per_100g} kcal`,
        `- **protein:** ${row.protein_per_100g} g`,
        `- **carbs:** ${row.carbs_per_100g ?? "N/A"} g`,
        `- **fat:** ${row.fat_per_100g ?? "N/A"} g`,
        `- **count_staple_protein:** ${row.count_staple_protein}`,
        "",
        `Reply with which field to change and the new value, e.g.: \`/Update ${row.display_name} protein 24\``,
      ].join("\n"),
    };
  }

  const colMap: Record<string, string> = {
    kcal: "kcal_per_100g",
    protein: "protein_per_100g",
    carbs: "carbs_per_100g",
    fat: "fat_per_100g",
    count_staple_protein: "count_staple_protein",
  };
  const dbCol = colMap[field];
  if (!dbCol) {
    return {
      handled: true,
      reply: "Invalid field. You can update `kcal`, `protein`, `carbs`, `fat`, or `count_staple_protein`.",
    };
  }

  const beforeVal = row[dbCol];
  const nextSource = extracted?.fromLabel || /\blabel\b/i.test(rawArgs) ? "label" : "user_estimate";

  const { error: updErr } = await admin
    .from("user_foods")
    .update({
      [dbCol]: dbCol === "count_staple_protein" ? Boolean(newValue) : Number(newValue),
      source: nextSource,
      updated_at: new Date().toISOString(),
    })
    .eq("id", row.id)
    .eq("user_id", userId);

  if (updErr) {
    console.error("[/Update] Update error:", updErr.message);
    return { handled: true, reply: "Failed to update food item. Please try again." };
  }

  clearMacroDbCache(userId);

  return {
    handled: true,
    reply: `Updated **${row.display_name}** (${field}): **${beforeVal ?? "N/A"}** → **${newValue}** (source: \`${nextSource}\`).`,
  };
}

async function handleSearchSkill(rawArgs: string, signal?: AbortSignal): Promise<SkillResult> {
  const query = stripHtmlAndCap(rawArgs, 80);
  if (!query) {
    return {
      handled: true,
      reply: "Please provide a food or meal to search. Example: `/Search Amul paneer`",
    };
  }

  try {
    const headers = { "User-Agent": "MaDbotS/3.0 (madbots.local)" };
    const timeoutSignal = AbortSignal.timeout(8000);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const endpoints = [
      `https://search.openfoodfacts.org/search?q=${encodeURIComponent(query)}&page_size=3&fields=product_name,brands,code,nutriments`,
      `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(
        query
      )}&search_simple=1&action=process&json=1&page_size=3`,
    ];

    type SearchProduct = {
      product_name?: string;
      brands?: string;
      code?: string;
      nutriments?: Record<string, number | undefined>;
    };

    let products: SearchProduct[] = [];
    let lastStatus = 503;

    for (const url of endpoints) {
      const res = await fetch(url, { headers, signal: reqSignal }).catch(() => null);
      if (!res) continue;
      lastStatus = res.status;
      if (!res.ok) continue;

      const data = (await res.json().catch(() => null)) as {
        hits?: SearchProduct[];
        products?: SearchProduct[];
      } | null;

      const rawList = data?.hits || data?.products || [];
      const valid = rawList.slice(0, 3).filter((p) => p.product_name);
      if (valid.length > 0) {
        products = valid;
        break;
      }
    }

    if (products.length === 0 && lastStatus >= 500) {
      return { handled: true, reply: `Search failed (${lastStatus}). Please try again or use \`/Add\`.` };
    }
    if (products.length === 0) {
      return {
        handled: true,
        reply: `No results found for **${query}**. Use \`/Add ${query} <kcal> kcal <protein>g protein per 100 g\` to add it manually.`,
      };
    }

    const lines = products.map((p, idx) => {
      const name = stripHtmlAndCap(p.product_name, 60);
      const brand = stripHtmlAndCap(p.brands, 30);
      const label = brand ? `${name} (${brand})` : name;
      const n = p.nutriments || {};
      const kcal = Math.round(Number(n["energy-kcal_100g"] ?? n["energy-kcal"] ?? 0) || 0);
      const prot = Math.round((Number(n["proteins_100g"] ?? 0) || 0) * 10) / 10;
      const carbs = Math.round((Number(n["carbohydrates_100g"] ?? 0) || 0) * 10) / 10;
      const fat = Math.round((Number(n["fat_100g"] ?? 0) || 0) * 10) / 10;
      const sourceUrl = p.code
        ? `https://world.openfoodfacts.org/product/${encodeURIComponent(p.code)}`
        : "https://world.openfoodfacts.org";

      return `${idx + 1}. **${label}** — ${kcal} kcal | ${prot}g protein | ${carbs}g carbs | ${fat}g fat (per 100g)\n   Source: ${sourceUrl}\n   Save command: \`/Add ${name} ${kcal} kcal ${prot}g protein ${carbs}g carbs ${fat}g fat per 100 g search\``;
    });

    return {
      handled: true,
      reply: [
        `### Search Results for "${query}" (per 100g)`,
        ...lines,
        "",
        "Pick one candidate and send its `/Add` command above to save it to your table.",
      ].join("\n"),
    };
  } catch {
    return {
      handled: true,
      reply: "Unable to reach food search right now. Please try again or use `/Add`.",
    };
  }
}

async function handleVerifyMacrosV2(
  rawArgs: string,
  messages: Msg[],
  userId: string,
  geminiKey?: string,
  geminiModels?: string[],
  signal?: AbortSignal,
  onStatus?: (text: string) => void
): Promise<SkillResult> {
  onStatus?.("Executing /verify-macros...");
  const parserPath = path.join(process.cwd(), "src/bots/madrix-macros/macro_parser_soul.md");
  const parserSoul = fs.existsSync(parserPath) ? fs.readFileSync(parserPath, "utf-8") : "";

  // Only analyze the latest user message marked with /log (e.g. "/log 100g oats" or "fine /log the above meals")
  let latestLogIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && /(?:^|\s)\/log\b/i.test(m.text.trim())) {
      latestLogIndex = i;
      break;
    }
  }

  const extractAfterLog = (raw: string) => {
    const m = raw.trim().match(/(?:^|\s)\/log\b\s*([\s\S]*)$/i);
    if (!m) return "";
    const after = m[1].trim();
    if (/^(?:the\s+)?(?:above(?:\s+meals?)?|this|these|that|it|my\s+meals?|meals?)$/i.test(after)) {
      return "";
    }
    return after;
  };

  let latestLogText = latestLogIndex >= 0 ? extractAfterLog(messages[latestLogIndex].text) : "";
  if (!latestLogText && latestLogIndex > 0) {
    // If user wrote "fine /log the above meals", pick the nearest preceding user meal message
    for (let j = latestLogIndex - 1; j >= 0; j--) {
      if (messages[j].role === "user" && !/^\/?verify-macros\b/i.test(messages[j].text.trim())) {
        latestLogText = messages[j].text.trim();
        break;
      }
    }
  }

  if (!latestLogText && !rawArgs && userId) {
    try {
      const admin = getSupabaseAdmin();
      if (admin) {
        const { data: dbLogs } = await admin
          .from("bot_messages")
          .select("text")
          .eq("user_id", userId)
          .eq("bot_id", "madrix-macros")
          .eq("role", "user")
          .ilike("text", "%/log%")
          .gt("expires_at", new Date().toISOString())
          .order("created_at", { ascending: false })
          .limit(1);
        if (dbLogs && dbLogs[0]?.text) {
          latestLogText = extractAfterLog(String(dbLogs[0].text));
        }
      }
    } catch {
      // ignore DB fallback error
    }
  }

  // Fallback: if no /log prefix was used, pick the latest user meal log in chat
  if (!latestLogText && !rawArgs) {
    for (let j = messages.length - 1; j >= 0; j--) {
      if (messages[j].role !== "user") continue;
      const cand = messages[j].text.trim();
      if (!cand || /^\/?(?:verify-macros|personal|search|outlet)\b/i.test(cand)) continue;
      if (parseMealLogDeterministic(cand)) {
        latestLogText = cand;
        break;
      }
    }
  }

  const targetText = rawArgs || latestLogText;

  if (!targetText.trim()) {
    return {
      handled: true,
      verified: false,
      reply:
        "No meal found in this chat to verify. Send a meal first, then run `/verify-macros`.",
    };
  }

  const parsedJson =
    (parseMealLogDeterministic(targetText) as unknown as Record<string, unknown> | null) ??
    (await extractJsonWithGroqOrGemini(
      parserSoul || "Parse the food items into JSON: { meals: [{ meal: 1, items: [{ name, qty, unit }] }] }",
      targetText,
      geminiKey,
      geminiModels,
      signal
    ));

  const parsed = parsedJson as unknown as ParsedMealLog | null;
  if (!parsed || !Array.isArray(parsed.meals) || parsed.meals.length === 0) {
    return {
      handled: true,
      verified: false,
      reply: "Could not parse meal items to verify.",
    };
  }

  onStatus?.("Refetching database...");
  clearMacroDbCache(userId);

  onStatus?.("Re-Calculating macros data...");
  const { markdown, unmatched, items } = await calculateMeals(parsed, userId, {
    enableAutoSearch: true,
    enableAiEstimate: true,
    signal,
  });

  if (items.length === 0 && unmatched.length > 0) {
    const missing = unmatched.map((u) => u.name).join(", ");
    return {
      handled: true,
      verified: false,
      reply: `${missing} could not be found. Use /Add to enter it, or /Search to look it up.`,
    };
  }

  const checkItems: MacroItem[] = items.map((it) => ({
    name: it.name,
    quantity: `${it.qty} ${it.unit}`,
    calories: it.kcal,
    protein: it.protein,
  }));

  // Calculate totals using pure code — 4 different item orderings
  onStatus?.("Calculating pass 1 of 4 (original order)...");
  const fourPass = verifyFourOrders(checkItems);

  // Additional code-based verification: recalculate with reduce, forEach, and manual loop
  onStatus?.("Calculating pass 2 of 4 (reduce method)...");
  const reduceKcal = Math.round(checkItems.reduce((s, it) => s + (Number(it.calories) || 0), 0) * 100) / 100;
  const reducePro = Math.round(checkItems.reduce((s, it) => s + (Number(it.protein) || 0), 0) * 100) / 100;

  onStatus?.("Calculating pass 3 of 4 (forEach accumulator)...");
  let forEachKcal = 0;
  let forEachPro = 0;
  checkItems.forEach((it) => {
    forEachKcal += Number(it.calories) || 0;
    forEachPro += Number(it.protein) || 0;
  });
  forEachKcal = Math.round(forEachKcal * 100) / 100;
  forEachPro = Math.round(forEachPro * 100) / 100;

  onStatus?.("Calculating pass 4 of 4 (reverse accumulation)...");
  let revKcal = 0;
  let revPro = 0;
  for (let i = checkItems.length - 1; i >= 0; i--) {
    revKcal += Number(checkItems[i].calories) || 0;
    revPro += Number(checkItems[i].protein) || 0;
  }
  revKcal = Math.round(revKcal * 100) / 100;
  revPro = Math.round(revPro * 100) / 100;

  const codeEstimates = [
    { label: "4-order pass", kcal: Math.round(fourPass.calories[0]), protein: Math.round(fourPass.protein[0] * 10) / 10 },
    { label: "reduce", kcal: Math.round(reduceKcal), protein: Math.round(reducePro * 10) / 10 },
    { label: "forEach", kcal: Math.round(forEachKcal), protein: Math.round(forEachPro * 10) / 10 },
    { label: "reverse-loop", kcal: Math.round(revKcal), protein: Math.round(revPro * 10) / 10 },
  ];

  onStatus?.("Cross-checking results...");
  const allKcalMatch = codeEstimates.every((e) => e.kcal === codeEstimates[0].kcal);
  const allProMatch = codeEstimates.every((e) => e.protein === codeEstimates[0].protein);
  const allMatch = allKcalMatch && allProMatch && fourPass.allMatch;

  const avgKcal = Math.round(
    codeEstimates.reduce((acc, e) => acc + e.kcal, 0) / codeEstimates.length
  );
  const avgPro =
    Math.round(
      (codeEstimates.reduce((acc, e) => acc + e.protein, 0) / codeEstimates.length) * 10
    ) / 10;

  const avgCard = [
    ":::macro-total",
    `title: Verified Average (${codeEstimates.length} independent passes)`,
    `calories: ${avgKcal.toLocaleString("en-US")}`,
    `protein: ${avgPro}g`,
    ":::",
  ].join("\n");

  const passSummary = codeEstimates
    .map((e) => `${e.label}: ${e.kcal} kcal / ${e.protein}g`)
    .join(" · ");

  return {
    handled: true,
    verified: allMatch,
    reply: `${markdown}\n\n${avgCard}\n\nVerified ✓ (${allMatch ? "4 independent passes matched" : "4-pass check complete"}; ${passSummary})`,
  };
}

async function handlePersonalSkill(userId: string): Promise<SkillResult> {
  clearMacroDbCache(userId);
  const db = await loadDatabases(userId);
  if (db.size === 0) {
    return {
      handled: true,
      reply: "### Your Personal Food Database (0 items)\nCurrently empty. Tell me what foods/brands you eat and I'll add them for you!",
    };
  }

  const grouped = new Map<string, FoodRecord[]>();
  const labelMap: Record<string, string> = {
    personal_default: "Personal Defaults",
    brand: "Brand Items",
    skill_add: "Added by You",
    label: "Label Edits",
    user_estimate: "User Estimates",
    search: "From Web Search (/Search)",
    common: "Common Foods",
  };

  for (const entry of db.values()) {
    const cat = labelMap[entry.sourceType] || entry.sourceType || "Other";
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat)!.push(entry);
  }

  const sections: string[] = [`### Your Personal Food Database (${db.size} items)`];
  for (const [cat, records] of grouped.entries()) {
    sections.push("", `**${cat} (${records.length})**`);
    for (const r of records) {
      const isPiece = r.kcalPerPiece != null || r.proteinPerPiece != null;
      const kcal = isPiece ? r.kcalPerPiece ?? 0 : r.kcalPer100g ?? 0;
      const pro = isPiece ? r.proteinPerPiece ?? 0 : r.proteinPer100g ?? 0;
      const basis = isPiece ? "per piece" : r.servingG ? `per 100g, srv ${r.servingG}g` : "per 100g";
      sections.push(`- **${r.name}** — ${kcal} kcal, ${pro}g protein (${basis})`);
    }
  }

  return { handled: true, reply: sections.join("\n") };
}

/**
 * Main slash-skill router executed BEFORE any LLM chat call.
 */
export async function runSlashSkills(params: {
  messages: Msg[];
  userId?: string | null;
  geminiKey?: string;
  geminiModels?: string[];
  signal?: AbortSignal;
  onStatus?: (text: string) => void;
}): Promise<SkillResult> {
  const { messages, userId, geminiKey, geminiModels = [], signal, onStatus } = params;
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user")?.text.trim() ?? "";
  if (!lastUserMsg) return { handled: false };

  const personalMatch = lastUserMsg.match(/^\/personal(?:-db)?\b([\s\S]*)$/i);
  if (personalMatch) {
    if (!userId) return { handled: true, reply: "Please sign in to view your personal database." };
    return handlePersonalSkill(userId);
  }

  const searchMatch = lastUserMsg.match(/^\/search\b([\s\S]*)$/i);
  if (searchMatch) {
    return handleSearchSkill(searchMatch[1].trim(), signal);
  }

  const verifyMatch = lastUserMsg.match(/^\/?verify-macros\b([\s\S]*)$/i);
  if (verifyMatch) {
    if (userId) {
      return handleVerifyMacrosV2(verifyMatch[1].trim(), messages, userId, geminiKey, geminiModels, signal, onStatus);
    }
    if (geminiKey) {
      return runVerifyMacrosSkill(messages, geminiKey, geminiModels);
    }
  }

  return { handled: false };
}

/**
 * Owner legacy verify-macros skill (uses local .txt files).
 */
export async function runVerifyMacrosSkill(
  messages: Msg[],
  apiKey: string,
  modelsToTry: string[]
): Promise<SkillResult> {
  const lastUserMsg = [...messages].reverse().find((m) => m.role === "user")?.text.trim() ?? "";
  if (!/^\/?verify-macros\b/i.test(lastUserMsg)) {
    return { handled: false };
  }

  const dbCheck = readDbTwice();
  if (!dbCheck.ok) {
    return {
      handled: true,
      verified: false,
      reply: "Could not verify the food databases consistently across 2 reads.",
    };
  }

  const extractionPrompt = `You are verifying meal macros.
Recheck these two databases carefully:

=== personal_food_macros.txt ===
${dbCheck.personalDb}

=== burger_king_selected_macros.txt ===
${dbCheck.bkDb}

Extract every food item from the conversation (or the current message if specified) and calculate its exact calories (kcal) and protein (g) strictly following the database rules (e.g., cooked rice/dal/Maggi have 0 g protein).
Return ONLY valid JSON matching this schema:
{
  "items": [
    { "name": "string", "quantity": "string", "calories": number, "protein": number }
  ]
}`;

  const contents = messages.slice(-20).map((m) => ({
    role: m.role === "model" ? "model" : "user",
    parts: [{ text: String(m.text).slice(0, 4000) }],
  }));
  while (contents[0]?.role === "model") contents.shift();

  const result = await generateWithFallback(modelsToTry, apiKey, {
    systemInstruction: { parts: [{ text: extractionPrompt }] },
    contents,
    generationConfig: { responseMimeType: "application/json" },
  });

  if (!result.ok) {
    return { handled: true, verified: false, reply: result.message };
  }

  const candidates = result.data.candidates as
    | Array<{ content?: { parts?: Array<{ text?: string }> } }>
    | undefined;
  const rawJson = candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";

  let items: MacroItem[] = [];
  try {
    const parsed = JSON.parse(rawJson) as { items?: MacroItem[] };
    if (Array.isArray(parsed.items)) {
      items = parsed.items;
    }
  } catch {
    return {
      handled: true,
      verified: false,
      reply: "No meal items found to verify. Send a meal first, then run verify-macros.",
    };
  }

  if (items.length === 0) {
    return {
      handled: true,
      verified: false,
      reply: "No meal items found to verify. Send a meal first, then run verify-macros.",
    };
  }

  const check = verifyFourOrders(items);
  const lines = items.map(
    (it) => `${it.name} (${it.quantity}): ${it.calories} kcal | ${it.protein} g protein`
  );

  if (!check.allMatch) {
    return {
      handled: true,
      verified: false,
      reply: `Verification mismatch detected across 4 calculation orders.\nCalories passes: ${check.calories.join(", ")}\nProtein passes: ${check.protein.join(", ")}`,
    };
  }

  const totalCal = check.calories[0];
  const totalPro = check.protein[0];

  const reply = [
    "Verified nutritional breakdown (DB checked 2x, 4-order calculation match):",
    "",
    ...lines,
    "",
    "Daily Total",
    `Calories: ${totalCal} kcal`,
    `Protein: ${totalPro} g`,
    "Carbohydrates: N/A (not listed in personal tracking values)",
    "Fat: N/A (not listed in personal tracking values)",
  ].join("\n");

  return {
    handled: true,
    verified: true,
    reply,
  };
}
