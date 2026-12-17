import fs from "fs";
import path from "path";
import { BOTS, LEVELS, type CustomBotConfig } from "@/lib/bots";
import { PROMPTS } from "@/lib/prompts";
import { generateWithFallback } from "@/lib/gemini";
import { cleanReply } from "@/lib/formatReply";
import { runSlashSkills } from "@/lib/skills";
import {
  calculateMeals,
  clearMacroDbCache,
  loadDatabases,
  normalizeParsedMealLog,
  parseMealLogDeterministic,
  searchOpenFoodFactsCached,
  type ParsedMealLog,
} from "@/lib/calculateMacros";
import { parseOutletCommand } from "@/lib/outlets";
import {
  NEW_USER_ONBOARDING_PROMPT,
  buildFoodDbPromptContext,
  getSharedFoodTable,
  matchInRecords,
  searchSharedTablesForBrandItem,
  type FoodRecord,
} from "@/lib/foodLookup";
import { getSupabaseAdmin } from "@/lib/supabase";
import { callGroqGuarded } from "@/lib/groqGuard";
import { MACROS_TOOLS, handleMacrosToolCall } from "@/bots/madrix-macros/tools";
import { callGroqMacroChief } from "@/bots/madrix-macros/groqMacro";
import { runMacroOpsPipeline } from "@/lib/macroOps/runOps";
import { callGroqBhima } from "@/bots/bhima-coach/groqBhima";
import { callGroqDexter } from "@/bots/madrix-codes/groqDexter";
import { callGroqRehab } from "@/bots/madrix-rehab/groqRehab";

export type Msg = { role: "user" | "model"; text: string };
export type GeminiPart = { text?: string; functionCall?: { name: string; args?: Record<string, unknown> } };

export type FallbackEvent = {
  stage: string;
  model: string;
  error: string;
  nextAction: string;
};

type GroqResult = {
  ok: boolean;
  status?: number;
  reply: string;
  responseTime: string;
  modelUsed?: string;
};

type GroqHandlerFn = (
  messages: Msg[],
  overrideApiKey?: string,
  customModels?: string[],
  signal?: AbortSignal
) => Promise<GroqResult>;

const GROQ_CONFIG: Record<
  string,
  {
    handler: GroqHandlerFn;
    envKeyName: string;
    modelEnvName: string;
    defaultModel: string;
  }
> = {
  "madrix-macros": {
    handler: callGroqMacroChief,
    envKeyName: "GROQ_API_KEY_MACROS",
    modelEnvName: "GROQ_MODEL_MACROS",
    defaultModel: "qwen/qwen3.8-27b",
  },
  "bhima-coach": {
    handler: callGroqBhima,
    envKeyName: "GROQ_API_KEY_BHIMA",
    modelEnvName: "GROQ_MODEL_BHIMA",
    defaultModel: "openai/gpt-oss-120b",
  },
  "madrix-codes": {
    handler: callGroqDexter,
    envKeyName: "GROQ_API_KEY_DEXTER",
    modelEnvName: "GROQ_MODEL_DEXTER",
    defaultModel: "openai/gpt-oss-20b",
  },
  "madrix-rehab": {
    handler: callGroqRehab,
    envKeyName: "GROQ_API_KEY_REHAB",
    modelEnvName: "GROQ_MODEL_REHAB",
    defaultModel: "openai/gpt-oss-120b",
  },
};

const PARSER_SOUL_PATH = path.join(process.cwd(), "src/bots/madrix-macros/macro_parser_soul.md");

function formatFoodListLines(records: FoodRecord[], limit = 60): string[] {
  const lines = records.slice(0, limit).map((entry) => {
    const brandPrefix =
      entry.brand && !entry.name.toLowerCase().includes(entry.brand.toLowerCase())
        ? `${entry.brand} `
        : "";
    const isPiece = entry.kcalPerPiece != null || entry.proteinPerPiece != null;
    const kcal = isPiece ? entry.kcalPerPiece ?? 0 : entry.kcalPer100g ?? 0;
    const pro = isPiece ? entry.proteinPerPiece ?? 0 : entry.proteinPer100g ?? 0;
    const basis = isPiece ? "per piece" : entry.servingG ? `per 100g (srv ${entry.servingG}g)` : "per 100g";
    return `- **${brandPrefix}${entry.name}** — ${kcal} kcal, ${pro}g protein (${basis})`;
  });
  if (records.length > limit) {
    lines.push(`- ...and ${records.length - limit} more`);
  }
  return lines;
}

function formatPersonalDbSections(db: Map<string, FoodRecord>): string[] {
  if (db.size === 0) {
    return [
      "### Your Personal Food Database (0 items)",
      "Your personal database is currently empty. Use `/Add` or `/Search` to add foods.",
    ];
  }
  const grouped = new Map<string, FoodRecord[]>();
  const labelMap: Record<string, string> = {
    personal_default: "Personal Defaults",
    skill_add: "Added by You (/Add)",
    brand: "Brand Items",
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
  const out: string[] = [`### Your Personal Food Database (${db.size} items)`];
  for (const [cat, records] of grouped.entries()) {
    out.push("", `**${cat} (${records.length})**`, ...formatFoodListLines(records, 40));
  }
  return out;
}

async function handleShowMyTableIntent(
  userText: string,
  userId?: string | null
): Promise<{ handled: boolean; reply?: string }> {
  const normalized = userText.trim();
  const isShowTable =
    /\b(show|list|view|get|display|what(?:'s| is)\s+in)\s+(me\s+)?(all\s+)?(my\s+|the\s+)?(?:[\w-]+\s+){0,2}(table|foods|db|database|databases|data|datasheet|groceries|grocery|protein\s*powders?)\b/i.test(
      normalized
    ) ||
    /^(?:my\s+)?(food\s+table|personal\s+db|personal\s+database|personal\s+data(?:sheet)?|groceries(?:\s+db|\s+database)?|protein\s*powders?(?:\s+db|\s+database)?)$/i.test(
      normalized
    );
  if (!isShowTable) return { handled: false };

  const wantsGroceries = /\b(grocer(?:y|ies)|grocery_macros)\b/i.test(normalized);
  const wantsPowders = /\b(protein\s*powders?|protein_powders|whey\s+db)\b/i.test(normalized);
  const wantsPersonal = /\b(personal|user_foods|my\s+foods?|food\s+table)\b/i.test(normalized);
  const wantsAll = /\ball\b|\bdatabases\b/i.test(normalized);

  const sections: string[] = [];

  if (wantsGroceries || wantsAll) {
    const groceries = await getSharedFoodTable("grocery_macros", userId || "shared");
    sections.push(
      `### Groceries Database (${groceries.length} items)`,
      ...(groceries.length > 0 ? formatFoodListLines(groceries) : ["- No items found in `grocery_macros`."])
    );
  }

  if (wantsPowders || wantsAll) {
    const powders = await getSharedFoodTable("protein_powders", userId || "shared");
    if (sections.length > 0) sections.push("");
    sections.push(
      `### Protein Powders Database (${powders.length} items)`,
      ...(powders.length > 0 ? formatFoodListLines(powders) : ["- No items found in `protein_powders`."])
    );
  }

  if (wantsPersonal || wantsAll || (!wantsGroceries && !wantsPowders)) {
    if (!userId) {
      if (sections.length === 0) {
        return { handled: true, reply: "Please sign in to view your personal food database." };
      }
    } else {
      const db = await loadDatabases(userId);
      if (sections.length > 0) sections.push("");
      sections.push(...formatPersonalDbSections(db));
    }
  }

  return { handled: true, reply: sections.join("\n") };
}

const GROQ_PARSER_CACHE_TTL_MS = 10 * 60 * 1000;
const groqParserCache = new Map<string, { parsed: ParsedMealLog; expiresAt: number }>();

async function handlePendingWebSaveConfirmation(
  userText: string,
  messages: Msg[],
  userId?: string | null
): Promise<{ handled: boolean; reply?: string }> {
  if (!userId) return { handled: false };
  if (!/^(yes|yep|yeah|sure|ok|please|add it|save it|do it)\b/i.test(userText.trim())) {
    return { handled: false };
  }
  const lastModelMsg = [...messages].reverse().find((m) => m.role === "model")?.text ?? "";
  const askMatches = Array.from(lastModelMsg.matchAll(/Want me to add (.+?) to your database\?/gi));
  if (askMatches.length === 0) return { handled: false };

  const admin = getSupabaseAdmin();
  if (!admin) return { handled: false };

  const savedNames: string[] = [];
  for (const m of askMatches) {
    const itemName = m[1].trim();
    const candidate = await searchOpenFoodFactsCached(itemName);
    if (!candidate) continue;

    const { error } = await admin.from("user_foods").upsert(
      {
        user_id: userId,
        display_name: candidate.name,
        kcal_per_100g: candidate.kcalPer100g,
        protein_per_100g: candidate.proteinPer100g,
        carbs_per_100g: candidate.carbsPer100g,
        fat_per_100g: candidate.fatPer100g,
        source: "search",
        count_staple_protein: false,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id,display_name" }
    );
    if (!error) savedNames.push(candidate.name);
  }

  if (savedNames.length > 0) {
    clearMacroDbCache(userId);
    return {
      handled: true,
      reply: `Saved **${savedNames.join(", ")}** to your database (\`source: search\`, \`verified: false\`).`,
    };
  }
  return { handled: true, reply: "Could not save the item right now. Try `/Add` instead." };
}

type DbBrandUpdateSpec = { target?: string | null; replacement: string };

async function extractNaturalDbUpdates(
  userText: string,
  signal?: AbortSignal
): Promise<DbBrandUpdateSpec[]> {
  const groqKey = process.env.GROQ_API_KEY_MACROS || process.env.GROQ_API_KEY;
  if (groqKey) {
    try {
      const res = await callGroqGuarded({
        model: process.env.GROQ_MODEL_MACROS || "qwen/qwen3.8-27b",
        apiKey: groqKey,
        body: {
          temperature: 0,
          max_tokens: 320,
          messages: [
            {
              role: "system",
              content:
                'Extract food database brand/item replacements from the user message. Reply ONLY valid JSON: {"updates":[{"target":"base food name or null","replacement":"new branded food name"}]}. Fix obvious typos in food/brand names ONLY if clear, otherwise keep words.',
            },
            { role: "user", content: userText },
          ],
        },
        signal,
      });
      if (res.ok) {
        const raw = String(res.data?.choices?.[0]?.message?.content || "");
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          const parsed = JSON.parse(m[0]) as { updates?: Array<{ target?: unknown; replacement?: unknown }> };
          if (Array.isArray(parsed.updates) && parsed.updates.length > 0) {
            return parsed.updates
              .map((u) => ({
                target: u.target ? String(u.target).trim() : null,
                replacement: String(u.replacement || "").trim(),
              }))
              .filter((u) => u.replacement.length > 0);
          }
        }
      }
    } catch {
      // fall through to deterministic regex fallback
    }
  }

  // Regex fallback for "update database with X and Y to Z change A to B" or "add X in it"
  const cleaned = userText
    .replace(/\b(?:update|modify|edit|change|add|save|put|include)\s+(?:my\s+)?(?:personal\s+)?(?:food\s+)?(?:database|db|food\s+table|list)\s*(?:with|to|:)?/gi, "")
    .replace(/^\s*(?:add|save|put|include)\s+/i, "")
    .replace(/\s+(?:in|to)\s+(?:it|my\s+(?:database|db|list|food\s+table))\s*$/i, "")
    .trim();
  const clauses = cleaned
    .split(/\s*(?:,|;|\band\b|\bchange\b|\bswap\b|\breplace\b)\s*/i)
    .map((c) => c.trim())
    .filter(Boolean);

  const out: DbBrandUpdateSpec[] = [];
  for (const clause of clauses) {
    const toMatch = clause.match(/^(.+?)\s+(?:to|with|for|->)\s+(.+)$/i);
    if (toMatch) {
      out.push({ target: toMatch[1].trim(), replacement: toMatch[2].trim() });
    } else if (clause.length >= 3) {
      out.push({ target: null, replacement: clause });
    }
  }
  return out;
}

function findMatchingUserFoodRow(
  userFoods: FoodRecord[],
  target: string | null | undefined,
  replacementName: string
): FoodRecord | null {
  if (target) {
    const direct = matchInRecords(userFoods, target);
    if (direct) return direct.entry;
  }
  // Try matching any existing user_foods item whose name is contained in replacementName
  const repLower = replacementName.toLowerCase();
  const sorted = [...userFoods].sort((a, b) => b.name.length - a.name.length);
  for (const row of sorted) {
    const rowLower = row.name.toLowerCase();
    if (rowLower.length >= 3 && repLower.includes(rowLower)) {
      return row;
    }
  }
  return null;
}

async function handleNaturalDbUpdateAndRecalculate(
  userText: string,
  messages: Msg[],
  userId: string | null | undefined,
  signal: AbortSignal,
  onStatus?: (text: string) => void
): Promise<{ handled: boolean; reply?: string; computedItems?: unknown[]; modelUsed?: string }> {
  const trimmed = userText.trim();
  const mentionsDb = /\b(database|db|personal\s+data(?:base)?|food\s+table|my\s+list|in\s+it|to\s+it)\b/i.test(trimmed);
  const hasBrandChangeVerb = /\b(update|change|swap|replace|set|add|save|put|include)\b/i.test(trimmed);
  const looksLikeQtyEditOnly = /\bto\s+\d+(?:\.\d+)?\s*(?:g|gm|grams?|ml|kg|pc|pcs|piece|pieces|scoop|scoops|cal|kcal)\b/i.test(
    trimmed
  );

  if (!hasBrandChangeVerb || (!mentionsDb && looksLikeQtyEditOnly)) {
    return { handled: false };
  }
  if (!mentionsDb && !/\b(?:change|swap|replace)\b.+\bto\b/i.test(trimmed)) {
    return { handled: false };
  }
  // Ignore slash commands (handled in Stage 0)
  if (trimmed.startsWith("/")) return { handled: false };

  if (!userId) {
    return { handled: true, reply: "Please sign in so I can update your personal food database." };
  }

  onStatus?.("Searching groceries & protein databases...");
  const specs = await extractNaturalDbUpdates(trimmed, signal);
  if (specs.length === 0) return { handled: false };

  const admin = getSupabaseAdmin();
  if (!admin) {
    return { handled: true, reply: "Database is temporarily unavailable. Please try again." };
  }

  const currentDb = await loadDatabases(userId);
  const currentUserFoods = Array.from(currentDb.values());

  const updatedSummaries: string[] = [];
  const notFoundQueries: string[] = [];

  for (const spec of specs) {
    const matchedBrand = await searchSharedTablesForBrandItem(spec.replacement, userId);
    if (!matchedBrand) {
      notFoundQueries.push(spec.replacement);
      continue;
    }

    const displayName =
      matchedBrand.brand && !matchedBrand.name.toLowerCase().includes(matchedBrand.brand.toLowerCase())
        ? `${matchedBrand.brand} ${matchedBrand.name}`
        : matchedBrand.name;

    const existingRow = findMatchingUserFoodRow(currentUserFoods, spec.target, `${spec.replacement} ${displayName}`);
    const payload = {
      user_id: userId,
      display_name: displayName,
      kcal_per_100g: matchedBrand.kcalPer100g,
      protein_per_100g: matchedBrand.proteinPer100g,
      carbs_per_100g: matchedBrand.carbsPer100g,
      fat_per_100g: matchedBrand.fatPer100g,
      serving_g: matchedBrand.servingG,
      serving_ml: null,
      kcal_per_piece: null,
      protein_per_piece: null,
      source: "brand",
      count_staple_protein: false,
      updated_at: new Date().toISOString(),
    };

    let writeErr: { message: string } | null = null;
    if (existingRow?.id) {
      const { error } = await admin.from("user_foods").update(payload).eq("id", existingRow.id).eq("user_id", userId);
      writeErr = error;
    } else {
      const { error } = await admin.from("user_foods").upsert(payload, { onConflict: "user_id,display_name" });
      writeErr = error;
    }

    if (!writeErr) {
      const srcLabel = matchedBrand.sourceTable === "protein_powders" ? "protein_powders" : matchedBrand.sourceTable;
      const srvText = matchedBrand.servingG ? `, srv ${matchedBrand.servingG}g` : "";
      updatedSummaries.push(
        `- ${existingRow ? `**${existingRow.name}** → ` : ""}**${displayName}** (${matchedBrand.kcalPer100g ?? 0} kcal, ${matchedBrand.proteinPer100g ?? 0}g protein/100g${srvText}) — from \`${srcLabel}\``
      );
    }
  }

  if (updatedSummaries.length === 0 && notFoundQueries.length > 0) {
    return {
      handled: true,
      reply: `Couldn't find matching items in groceries or protein powders for: ${notFoundQueries.map((q) => `**${q}**`).join(", ")}.`,
    };
  }

  clearMacroDbCache(userId);
  onStatus?.("Refreshing personal database & recalculating...");
  const refreshedDb = await loadDatabases(userId);

  const replyParts: string[] = ["### Personal Database Updated", ...updatedSummaries];
  if (notFoundQueries.length > 0) {
    replyParts.push("", `Not found in groceries/protein powders: ${notFoundQueries.join(", ")}`);
  }

  replyParts.push("", ...formatPersonalDbSections(refreshedDb));

  // Find previous food log in chat history and recalculate with updated personal DB
  let prevMealText = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "user") continue;
    const candidate = m.text.trim();
    if (!candidate || candidate === trimmed) continue;
    const stripped = candidate.replace(/(?:^|\s)\/log\b\s*/i, "").trim();
    if (stripped && parseMealLogDeterministic(stripped)) {
      prevMealText = stripped;
      break;
    }
  }

  if (prevMealText) {
    const prevParsed = parseMealLogDeterministic(prevMealText);
    if (prevParsed) {
      const { markdown, items, hasTotal } = await calculateMeals(prevParsed, userId, {
        enableAutoSearch: true,
        signal,
      });
      replyParts.push("", "---", "", "### Recalculated Previous Food Log", "", markdown);
      return {
        handled: true,
        reply: replyParts.join("\n"),
        computedItems: hasTotal ? items : undefined,
        modelUsed: "ts-db-update-recalc",
      };
    }
  }

  return {
    handled: true,
    reply: replyParts.join("\n"),
    modelUsed: "ts-db-update",
  };
}

async function tryHybridMacrosPipeline(
  userText: string,
  messages: Msg[],
  signal: AbortSignal,
  userId?: string | null,
  onStatus?: (text: string) => void
): Promise<{ handled: boolean; reply?: string; computedItems?: unknown[]; modelUsed?: string }> {
  // Handle /log <meal> OR conversational "/log the above meals" (saves to 24h memory)
  let workingText = userText;
  const logCmdMatch = workingText.trim().match(/(?:^|\s)\/log\b\s*([\s\S]*)$/i);
  if (logCmdMatch) {
    const afterLog = logCmdMatch[1].trim();
    const isReferenceOnly =
      !afterLog ||
      /^(?:the\s+)?(?:above(?:\s+meals?)?|this|these|that|it|my\s+meals?|meals?)$/i.test(afterLog);
    if (isReferenceOnly) {
      const latestBreakdown = [...messages]
        .reverse()
        .find((m) => m.role === "model" && /(?:Total Macros|Daily food macros|\|\s*Food item|\d+\s*Calories)/i.test(m.text));
      if (latestBreakdown) {
        return {
          handled: true,
          reply: `Logged! Saved that meal breakdown to your 24-hour memory — you can reference it or run \`/verify-macros\` anytime in the next 24h.\n\n${latestBreakdown.text}`,
          modelUsed: "ts-log-memory",
        };
      }
      return {
        handled: true,
        reply: "Type your meal after `/log`, e.g. `/log 100g oats and 4 whole eggs`, or calculate a meal first then say `/log the above meals`.",
      };
    }
    workingText = afterLog;
  }

  // Handle /outlet <Outlet> <food> before LLM (0 Groq calls)
  const outletCmd = parseOutletCommand(workingText);
  if (outletCmd) {
    if (!outletCmd.outlet || !outletCmd.foodQuery) {
      return {
        handled: true,
        reply: "Pick an outlet and type a food item, e.g. `/outlet KFC 1 classic zinger burger`.",
      };
    }
    onStatus?.("Finding food items...");
    const parsedOutletMeal =
      parseMealLogDeterministic(outletCmd.foodQuery) ?? {
        meals: [{ meal: 1, items: [{ name: outletCmd.foodQuery, qty: 1, unit: "count" }] }],
      };
    const { markdown, unmatched, items } = await calculateMeals(parsedOutletMeal, userId, {
      preferredOutlet: outletCmd.outlet.table,
      enableAutoSearch: true,
      onFoundAny: () => onStatus?.("Food items found, calculating macros..."),
      onAutoSearchStart: () => onStatus?.("Using auto search for missing items..."),
      onAutoSearchDone: () => onStatus?.("Food items found, calculating macros..."),
      signal,
    });
    return {
      handled: true,
      reply: markdown,
      computedItems: items.length > 0 && unmatched.length === 0 ? items : undefined,
      modelUsed: "ts-outlet-lookup",
    };
  }

  const saveConfirm = await handlePendingWebSaveConfirmation(userText, messages, userId);
  if (saveConfirm.handled) return saveConfirm;

  // Handle short follow-up edit like "make it 2" / "change to 2"
  const editMatch = workingText.trim().match(/^(?:make it|change(?: it)? to)\s+(\d+(?:\.\d+)?)\s*(g|gm|ml|pc|pcs)?$/i);
  let effectiveText = workingText;
  if (editMatch) {
    const prevUser = [...messages]
      .reverse()
      .find((m) => m.role === "user" && m.text.trim() !== userText.trim())?.text;
    const prevParsed = prevUser ? parseMealLogDeterministic(prevUser) : null;
    if (prevParsed && prevParsed.meals.length === 1 && prevParsed.meals[0].items.length === 1) {
      const nextQty = parseFloat(editMatch[1]);
      prevParsed.meals[0].items[0].qty = nextQty;
      onStatus?.("Finding food items...");
      const { markdown, items, hasTotal } = await calculateMeals(prevParsed, userId, {
        onFoundAny: () => onStatus?.("Food items found, calculating macros..."),
        onAutoSearchStart: () => onStatus?.("Using auto search for missing items..."),
        signal,
      });
      return {
        handled: true,
        reply: markdown,
        computedItems: hasTotal ? items : undefined,
        modelUsed: "ts-deterministic",
      };
    }
  }

  // 1. Try deterministic code parser first (0 Groq calls) — skip for conversational follow-up edits in an active chat
  const hasPriorModelReply = messages.some((m) => m.role === "model");
  const isFollowUpEdit =
    hasPriorModelReply &&
    (/^(update|increase|decrease|reduce|remove|delete|replace|set|edit|change|make it|actually|instead|i meant|i mean|add|drop|skip|what if|how about)\b/i.test(
      effectiveText.trim()
    ) ||
      /\b(in total|for the day|instead of|only|to \d+|by \d+)\b/i.test(effectiveText.trim()));

  if (isFollowUpEdit) {
    return { handled: false };
  }

  let parsed = parseMealLogDeterministic(effectiveText);
  let usedGroqParser = false;

  if (!parsed) {
    // Skip Groq meal parser for non-meal greetings, questions, or commands
    if (
      !effectiveText.trim() ||
      effectiveText.trim().startsWith("/") ||
      effectiveText.includes("?") ||
      /^(hi|hello|hey|thanks|thank you|who|what|why|how|when|where)\b/i.test(effectiveText.trim())
    ) {
      return { handled: false };
    }

    // 2. Check 10-minute Groq parser cache
    const normCacheKey = effectiveText.toLowerCase().replace(/\s+/g, " ").trim();
    const cachedParse = groqParserCache.get(normCacheKey);
    if (cachedParse && Date.now() < cachedParse.expiresAt) {
      parsed = cachedParse.parsed;
    } else {
      const apiKey = process.env.GROQ_API_KEY_MACROS || process.env.GROQ_API_KEY;
      if (!apiKey) return { handled: false };

      let parserSoul = "";
      try {
        if (fs.existsSync(PARSER_SOUL_PATH)) {
          parserSoul = fs.readFileSync(PARSER_SOUL_PATH, "utf-8");
        }
      } catch {
        return { handled: false };
      }
      if (!parserSoul) return { handled: false };

      try {
        const res = await callGroqGuarded({
          model: "openai/gpt-oss-20b",
          apiKey,
          body: {
            temperature: 0,
            include_reasoning: false,
            reasoning_effort: "low",
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: parserSoul },
              { role: "user", content: effectiveText },
            ],
          },
          signal,
        });

        if (!res.ok) return { handled: false };
        const rawJson = res.data?.choices?.[0]?.message?.content;
        if (!rawJson) return { handled: false };

        parsed = JSON.parse(rawJson) as ParsedMealLog;
        usedGroqParser = true;
        groqParserCache.set(normCacheKey, {
          parsed,
          expiresAt: Date.now() + GROQ_PARSER_CACHE_TTL_MS,
        });
      } catch {
        return { handled: false };
      }
    }
  }

  if (!parsed) return { handled: false };
  if (parsed.needsClarification && parsed.clarificationQuestion) {
    return { handled: true, reply: parsed.clarificationQuestion };
  }

  parsed = normalizeParsedMealLog(parsed, effectiveText);

  const totalParsedItems = Array.isArray(parsed.meals)
    ? parsed.meals.reduce((acc, m) => acc + (Array.isArray(m.items) ? m.items.length : 0), 0)
    : 0;
  if (parsed.isNonMeal || !Array.isArray(parsed.meals) || totalParsedItems === 0) {
    return { handled: false };
  }

  // Ambiguity check: e.g. "40gm eggs" -> ask instead of guessing
  for (const grp of parsed.meals) {
    for (const it of grp.items || []) {
      if (/\begg\b/i.test(it.name) && it.unit === "g" && it.qty > 0 && it.qty <= 60) {
        return {
          handled: true,
          reply: `"${it.qty}${it.unit} ${it.name}" is ambiguous — did you mean ${it.qty} g of egg or 1 whole egg?`,
        };
      }
    }
  }

  onStatus?.("Finding food items...");

  const { markdown, unmatched, items } = await calculateMeals(parsed, userId, {
    enableAutoSearch: true,
    onFoundAny: () => onStatus?.("Food items found, calculating macros..."),
    onAutoSearchStart: () => onStatus?.("Using auto search for missing items..."),
    onAutoSearchDone: () => onStatus?.("Food items found, calculating macros..."),
    signal,
  });

  // If nothing matched DB or OpenFoodFacts, let the smart AI model estimate & explain assumptions instead of a dead-end "Missing Items" block
  if (items.length > 0) {
    return {
      handled: true,
      reply: markdown,
      computedItems: unmatched.length === 0 ? items : undefined,
      modelUsed: usedGroqParser ? "openai/gpt-oss-20b+ts" : "ts-deterministic",
    };
  }

  return { handled: false };
}

function getCallSignal(globalSignal: AbortSignal): AbortSignal {
  return AbortSignal.any([globalSignal, AbortSignal.timeout(25_000)]);
}

function isRateLimitError(res: GroqResult): boolean {
  return res.status === 429 || /429|rate.?limit|too many/i.test(res.reply || "");
}

async function safeGroq(
  handler: GroqHandlerFn,
  messages: Msg[],
  signal: AbortSignal
): Promise<GroqResult> {
  try {
    return await handler(messages, undefined, undefined, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code || (err instanceof Error ? err.name : "ERR");
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Pipeline] Groq handler threw exception: ${code}: ${msg.slice(0, 200)}`);
    return {
      ok: false,
      status: 500,
      reply: `${code}: ${msg}`,
      responseTime: "0ms",
    };
  }
}

export function getBotCredentials(botId: string) {
  if (botId === "madrix-macros") {
    return {
      key: process.env.GEMINI_API_KEY_MACROS || process.env.GEMINI_API_KEY,
      model: process.env.GEMINI_MODEL_MACROS || process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
      fallbackModel:
        process.env.GEMINI_FALLBACK_MODEL_MACROS ||
        process.env.GEMINI_FALLBACK_MODEL ||
        "gemini-3.1-flash-lite",
    };
  }
  if (botId === "bhima-coach") {
    return {
      key: process.env.GEMINI_API_KEY_BHIMA || process.env.GEMINI_API_KEY,
      model: process.env.GEMINI_MODEL_BHIMA || process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
      fallbackModel:
        process.env.GEMINI_FALLBACK_MODEL_BHIMA ||
        process.env.GEMINI_FALLBACK_MODEL ||
        "gemini-3.1-flash-lite",
    };
  }
  return {
    key: process.env.GEMINI_API_KEY_CODES || process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL_CODES || process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    fallbackModel:
      process.env.GEMINI_FALLBACK_MODEL_CODES ||
      process.env.GEMINI_FALLBACK_MODEL ||
      "gemini-3.1-flash-lite",
  };
}

export async function runLLMPipeline(params: {
  botId: unknown;
  messages: unknown;
  level: unknown;
  customConfig?: CustomBotConfig;
  userId?: string | null;
  onStatus?: (text: string) => void;
}): Promise<{ status: number; body: Record<string, unknown> }> {
  const apiStartTime = performance.now();
  const globalSignal = AbortSignal.timeout(50_000);
  const { botId, messages, level, customConfig, userId, onStatus } = params;
  const owner = false; // Owner uses the exact same lookup engine as everyone else
  const builtInBot = BOTS.find((b) => b.id === botId);
  if ((!builtInBot && !customConfig) || !Array.isArray(messages) || messages.length === 0) {
    return { status: 400, body: { error: "bad request" } };
  }
  const bot = builtInBot ?? {
    id: String(botId),
    name: "Custom Bot",
  };

  const fallbackEvents: FallbackEvent[] = [];

  const deadlineExceeded = () => ({
    status: 200,
    body: {
      reply: "Servers are busy. Please try again in a minute.",
      fallbackEvents,
    },
  });

  // Resolve Gemini credentials early so nextAction strings can reference the real secondary model
  const creds = builtInBot
    ? getBotCredentials(builtInBot.id)
    : {
        key: customConfig?.apiKey || process.env.GEMINI_API_KEY,
        model: customConfig?.model || process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
        fallbackModel:
          customConfig?.fallbackModel || process.env.GEMINI_FALLBACK_MODEL || "gemini-3.1-flash-lite",
      };

  // Stage 0: Slash Skills (/Add, /verify-macros, /Update, /Search) routed before LLM
  if (bot.id === "madrix-macros") {
    if (globalSignal.aborted) return deadlineExceeded();
    try {
      const modelsToTry = Array.from(
        new Set([creds.model, creds.fallbackModel, "gemini-3.1-flash-lite"].filter(Boolean))
      );
      const skillResult = await runSlashSkills({
        messages: messages as Msg[],
        userId,
        geminiKey: creds.key,
        geminiModels: modelsToTry,
        signal: getCallSignal(globalSignal),
        onStatus,
      });
      if (skillResult.handled) {
        const elapsed = Math.round(performance.now() - apiStartTime);
        const responseTime = elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`;
        return {
          status: 200,
          body: {
            reply: skillResult.reply,
            verified: Boolean(skillResult.verified),
            placeholderHint: skillResult.placeholderHint,
            responseTime,
            modelUsed: creds.model,
            fallbackEvents: [],
          },
        };
      }
    } catch (skillErr) {
      console.error("[Pipeline] slash skill failed, falling through to normal flow:", skillErr);
    }
  }

  let isNewUserFirstChat = false;
  if (bot.id === "madrix-macros" && userId) {
    try {
      const userDb = await loadDatabases(userId);
      const hasCustomItems = Array.from(userDb.values()).some((r) => r.sourceType !== "personal_default");
      if (!hasCustomItems) {
        const admin = getSupabaseAdmin();
        if (admin) {
          const { count } = await admin
            .from("bot_messages")
            .select("id", { count: "exact", head: true })
            .eq("user_id", userId)
            .eq("bot_id", "madrix-macros");
          if ((count ?? 0) <= 12) {
            isNewUserFirstChat = true;
          }
        }
      }
    } catch {
      // ignore onboarding check error
    }
  }

  const logAndDecorateMacrosReply = (
    reply: string,
    pathName: "ops" | "legacy",
    modelUsed: string,
    tokensIn?: number,
    tokensOut?: number
  ): string => {
    const debugLine = `[macros] path=${pathName} model=${modelUsed} tokens_in=${tokensIn ?? 0} tokens_out=${tokensOut ?? 0}`;
    if (process.env.NODE_ENV !== "production" || process.env.MACROS_DEBUG === "1") {
      console.log(debugLine);
    }
    return process.env.MACROS_DEBUG === "1" ? `${reply}\n\n\`${debugLine}\`` : reply;
  };

  // Stage 0.6: Ops mode (MACROS_OPS_MODE=1): ONE LLM call interprets the message, code computes.
  // Never calls tryHybridMacrosPipeline or parseMealLogDeterministic for meal text.
  if (bot.id === "madrix-macros" && process.env.MACROS_OPS_MODE === "1") {
    if (globalSignal.aborted) return deadlineExceeded();
    const lastUserText = [...(messages as Msg[])].reverse().find((m) => m.role === "user")?.text ?? "";
    const toResponse = (
      reply: string,
      modelUsed: string,
      responseTime?: string,
      computedItems?: unknown[],
      tokensIn?: number,
      tokensOut?: number
    ) => ({
      status: 200,
      body: {
        reply: logAndDecorateMacrosReply(reply, "ops", modelUsed, tokensIn, tokensOut),
        computedItems,
        responseTime:
          responseTime ??
          (() => {
            const elapsed = Math.round(performance.now() - apiStartTime);
            return elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`;
          })(),
        modelUsed,
        fallbackEvents: [],
      },
    });

    if (isNewUserFirstChat) {
      return toResponse(NEW_USER_ONBOARDING_PROMPT, "ts-onboarding");
    }

    // Explicit /log reference-only or /log <meal> prefix stripping (no legacy meal parser)
    let opsText = lastUserText.trim();
    const logCmdMatch = opsText.match(/(?:^|\s)\/log\b\s*([\s\S]*)$/i);
    if (logCmdMatch) {
      const afterLog = logCmdMatch[1].trim();
      const isReferenceOnly =
        !afterLog ||
        /^(?:the\s+)?(?:above(?:\s+meals?)?|this|these|that|it|my\s+meals?|meals?)$/i.test(afterLog);
      if (isReferenceOnly) {
        const latestBreakdown = [...(messages as Msg[])]
          .reverse()
          .find((m) => m.role === "model" && /(?:Total Macros|Daily food macros|\|\s*Food item|\d+\s*Calories)/i.test(m.text));
        if (latestBreakdown) {
          return toResponse(
            `Logged! Saved that meal breakdown to your 24-hour memory — you can reference it or run \`/verify-macros\` anytime in the next 24h.\n\n${latestBreakdown.text}`,
            "ts-log-memory"
          );
        }
        return toResponse(
          "Type your meal after `/log`, e.g. `/log 100g oats and 4 whole eggs`, or calculate a meal first then say `/log the above meals`.",
          "ts-log-memory"
        );
      }
      opsText = afterLog;
    }

    // Explicit /outlet command (only when message starts with /outlet)
    const outletCmd = parseOutletCommand(opsText);
    if (outletCmd) {
      if (!outletCmd.outlet || !outletCmd.foodQuery) {
        return toResponse(
          "Pick an outlet and type a food item, e.g. `/outlet KFC 1 classic zinger burger`.",
          "ts-outlet-lookup"
        );
      }
      onStatus?.("Finding food items...");
      const parsedOutletMeal =
        parseMealLogDeterministic(outletCmd.foodQuery) ?? {
          meals: [{ meal: 1, items: [{ name: outletCmd.foodQuery, qty: 1, unit: "count" }] }],
        };
      const { markdown, unmatched, items } = await calculateMeals(parsedOutletMeal, userId, {
        preferredOutlet: outletCmd.outlet.table,
        enableAutoSearch: true,
        onFoundAny: () => onStatus?.("Food items found, calculating macros..."),
        onAutoSearchStart: () => onStatus?.("Using auto search for missing items..."),
        onAutoSearchDone: () => onStatus?.("Food items found, calculating macros..."),
        signal: getCallSignal(globalSignal),
      });
      return toResponse(
        markdown,
        "ts-outlet-lookup",
        undefined,
        items.length > 0 && unmatched.length === 0 ? items : undefined
      );
    }

    const saveConfirm = await handlePendingWebSaveConfirmation(lastUserText, messages as Msg[], userId);
    if (saveConfirm.handled && saveConfirm.reply) {
      return toResponse(saveConfirm.reply, "ts-web-save");
    }

    const opsRes = await runMacroOpsPipeline({
      userId,
      message: opsText,
      signal: getCallSignal(globalSignal),
      onStatus,
      geminiKey: creds.key,
      geminiModel: creds.model,
    });
    if (!opsRes.ok) {
      console.warn(`[Pipeline] MacroOps failed: ${opsRes.error}`);
      return deadlineExceeded();
    }
    return toResponse(
      opsRes.reply,
      opsRes.modelUsed || "macro-ops",
      opsRes.responseTime,
      undefined,
      opsRes.tokensIn,
      opsRes.tokensOut
    );
  }

  // Stage 0.5: Hybrid Fast-Path for Macro-Chief (Code parser -> Groq parser fallback -> foodLookup)
  // Skip fast-path during a new user's first-chat onboarding so the AI handles the entire setup flow
  if (bot.id === "madrix-macros" && !isNewUserFirstChat) {
    if (globalSignal.aborted) return deadlineExceeded();
    const lastUserText = [...(messages as Msg[])].reverse().find((m) => m.role === "user")?.text ?? "";
    const hybrid = await tryHybridMacrosPipeline(
      lastUserText,
      messages as Msg[],
      getCallSignal(globalSignal),
      userId,
      onStatus
    );
    if (hybrid.handled && hybrid.reply) {
      const elapsed = Math.round(performance.now() - apiStartTime);
      const responseTime = elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`;
      const modelUsed = hybrid.modelUsed || "ts-deterministic";
      return {
        status: 200,
        body: {
          reply: logAndDecorateMacrosReply(hybrid.reply, "legacy", modelUsed),
          computedItems: hybrid.computedItems,
          responseTime,
          modelUsed,
          fallbackEvents: [],
        },
      };
    }
  }

  // Stage 1 & 2: Table-driven Groq Primary + Conditional Retry
  // For madrix-macros, inject latest 24h /log memory from bot_messages if not already in current messages
  let llmMessages = messages as Msg[];
  if (bot.id === "madrix-macros" && userId) {
    const hasLogInChat = llmMessages.some((m) => /(?:^|\s)\/log\b/i.test(m.text));
    if (!hasLogInChat) {
      try {
        const admin = getSupabaseAdmin();
        if (admin) {
          const { data: recentLogs } = await admin
            .from("bot_messages")
            .select("role, text, created_at")
            .eq("user_id", userId)
            .eq("bot_id", "madrix-macros")
            .gt("expires_at", new Date().toISOString())
            .order("created_at", { ascending: false })
            .limit(10);
          if (recentLogs && recentLogs.length > 0) {
            const logIdx = recentLogs.findIndex((r) => r.role === "user" && /(?:^|\s)\/log\b/i.test(String(r.text)));
            if (logIdx >= 0) {
              const userLog = recentLogs[logIdx];
              const modelReply = recentLogs
                .slice(0, logIdx)
                .reverse()
                .find((r) => r.role === "model");
              const memMsgs: Msg[] = [{ role: "user", text: `[24h Saved Meal Log] ${userLog.text}` }];
              if (modelReply?.text) memMsgs.push({ role: "model", text: String(modelReply.text) });
              llmMessages = [...memMsgs, ...llmMessages];
            }
          }
        }
      } catch {
        // ignore memory fetch error
      }
    }
  }

  const macrosDbContext =
    bot.id === "madrix-macros"
      ? await buildFoodDbPromptContext(userId, { isNewUserFirstChat }).catch(() => "")
      : "";

  const groqCfg = GROQ_CONFIG[bot.id];
  if (groqCfg && (process.env[groqCfg.envKeyName] || process.env.GROQ_API_KEY)) {
    if (globalSignal.aborted) return deadlineExceeded();

    const groqModelName = process.env[groqCfg.modelEnvName] || groqCfg.defaultModel;
    const groqHandler: GroqHandlerFn =
      bot.id === "madrix-macros"
        ? (msgs, key, models, sig) =>
            callGroqMacroChief(msgs, key, models, sig, owner, macrosDbContext, userId)
        : groqCfg.handler;
    let groqRes = await safeGroq(groqHandler, llmMessages, getCallSignal(globalSignal));

    if (groqRes.ok && groqRes.reply?.trim()) {
      const modelUsed = groqRes.modelUsed || groqModelName;
      const finalReply =
        bot.id === "madrix-macros"
          ? logAndDecorateMacrosReply(groqRes.reply, "legacy", modelUsed)
          : groqRes.reply;
      return {
        status: 200,
        body: {
          reply: finalReply,
          responseTime: groqRes.responseTime,
          modelUsed,
          fallbackEvents,
        },
      };
    }

    // On any Groq error or 429, log server-side only and fall back to Gemini immediately (no 2nd Groq retry)
    console.warn(
      `[Pipeline] Groq fallback to Gemini (${creds.model}): model=${groqModelName} status=${groqRes.status ?? 500} reason=${(groqRes.reply || "Empty response").slice(0, 160)}`
    );
  }

  if (globalSignal.aborted) return deadlineExceeded();

  const { key, model, fallbackModel } = creds;
  if (!key || !model) {
    return {
      status: 200,
      body: {
        reply: `(${bot.name} demo reply) Add an API key in the bot settings or .env.local for real answers.`,
        fallbackEvents,
      },
    };
  }

  const contents = (messages as Msg[]).slice(-20).map((m) => ({
    role: m.role === "model" ? "model" : "user",
    parts: [{ text: String(m.text).slice(0, 4000) }],
  }));
  while (contents[0]?.role === "model") contents.shift();

  const lv = (LEVELS as readonly string[]).includes(String(level)) ? String(level) : undefined;
  const modelsToTry = Array.from(new Set([model, fallbackModel, "gemini-3.1-flash-lite"].filter(Boolean)));

  const basePromptText = builtInBot
    ? PROMPTS[builtInBot.id] ?? ""
    : String(customConfig?.soul || "You are a helpful AI assistant.");
  const promptText =
    bot.id === "madrix-macros" && macrosDbContext
      ? `${basePromptText}\n\n${macrosDbContext}`
      : basePromptText;
  const systemInstruction = { parts: [{ text: promptText }] };
  const supportsThinking = /gemini-2\.5|gemini-3/i.test(model);
  let generationConfig: Record<string, unknown> | undefined =
    lv && supportsThinking ? { thinkingConfig: { thinkingLevel: lv } } : undefined;
  const tools = bot.id === "madrix-macros" ? MACROS_TOOLS : undefined;

  // Stage 3: Gemini Secondary
  let result = await generateWithFallback(
    [model],
    key,
    {
      systemInstruction,
      contents,
      ...(generationConfig ? { generationConfig } : {}),
      tools,
    },
    1,
    getCallSignal(globalSignal)
  );

  // If Gemini rejected thinkingConfig with 400, retry once without generationConfig
  if (!result.ok && result.status === 400 && /thinking/i.test(result.message) && generationConfig) {
    console.warn(`[Pipeline] Model ${model} rejected thinkingConfig (400); retrying without generationConfig.`);
    generationConfig = undefined;
    if (!globalSignal.aborted) {
      result = await generateWithFallback(
        [model],
        key,
        { systemInstruction, contents, tools },
        1,
        getCallSignal(globalSignal)
      );
    }
  }

  let finalModelUsed = model;

  // Stage 4: Global Fallback (gemini-3.1-flash-lite) if secondary fails
  if (!result.ok) {
    if (globalSignal.aborted) return deadlineExceeded();

    const fallbackTarget = fallbackModel || "gemini-3.1-flash-lite";
    fallbackEvents.push({
      stage: "Gemini (Secondary)",
      model,
      error: result.message || "Model failed / busy",
      nextAction: `Switching to Global Fallback (${fallbackTarget})...`,
    });

    result = await generateWithFallback(
      [fallbackModel, "gemini-3.1-flash-lite"],
      key,
      {
        systemInstruction,
        contents,
        ...(generationConfig ? { generationConfig } : {}),
        tools,
      },
      2,
      getCallSignal(globalSignal)
    );
    finalModelUsed = fallbackTarget;

    if (!result.ok) {
      if (globalSignal.aborted) return deadlineExceeded();
      fallbackEvents.push({
        stage: "Gemini (Global Fallback)",
        model: fallbackTarget,
        error: result.message || "Global fallback failed",
        nextAction: "All model fallbacks exhausted",
      });
      return {
        status: 200,
        body: {
          reply: "Servers are busy. Please try again in a minute.",
          error: result.message,
          fallbackEvents,
        },
      };
    }
  }

  const getParts = (data: Record<string, unknown>): GeminiPart[] => {
    const candidates = data.candidates as Array<{ content?: { parts?: GeminiPart[] } }> | undefined;
    return candidates?.[0]?.content?.parts ?? [];
  };

  let parts = getParts(result.data);
  let loopContents: Array<Record<string, unknown>> = [...contents];

  for (let step = 0; step < 6; step++) {
    const fnCallParts = parts.filter((p) => p.functionCall);
    if (fnCallParts.length === 0 || bot.id !== "madrix-macros") break;
    if (globalSignal.aborted) return deadlineExceeded();

    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCallParts) {
      if (!part.functionCall) continue;
      let toolResult: Record<string, unknown>;
      try {
        toolResult = await handleMacrosToolCall(part.functionCall.name, part.functionCall.args, userId);
      } catch (toolErr) {
        const msg = toolErr instanceof Error ? toolErr.message : "Tool execution failed";
        console.error("[Pipeline] handleMacrosToolCall threw exception:", msg);
        toolResult = { ok: false, error: msg };
      }
      responseParts.push({
        functionResponse: { name: part.functionCall.name, response: toolResult },
      });
    }

    loopContents = [
      ...loopContents,
      { role: "model", parts },
      { role: "user", parts: responseParts },
    ];

    result = await generateWithFallback(
      modelsToTry,
      key,
      {
        systemInstruction,
        contents: loopContents,
        ...(generationConfig ? { generationConfig } : {}),
        tools,
      },
      2,
      getCallSignal(globalSignal)
    );

    if (!result.ok) {
      return {
        status: 200,
        body: {
          reply: globalSignal.aborted ? "Servers are busy. Please try again in a minute." : result.message,
          fallbackEvents,
        },
      };
    }
    parts = getParts(result.data);
  }

  const rawReply = parts.map((p) => p.text ?? "").join("");
  const cleanedReply = rawReply ? cleanReply(rawReply) : "No answer came back. Try again.";
  const reply =
    bot.id === "madrix-macros"
      ? logAndDecorateMacrosReply(cleanedReply, "legacy", finalModelUsed)
      : cleanedReply;
  const elapsed = Math.round(performance.now() - apiStartTime);
  const responseTime = elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`;
  return {
    status: 200,
    body: {
      reply,
      responseTime,
      modelUsed: finalModelUsed,
      fallbackEvents,
    },
  };
}
