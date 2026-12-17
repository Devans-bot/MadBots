# Macro-Chief (`madrix-macros`) — Complete Technical Architecture & Code Reference

> **Bot ID:** `madrix-macros`  
> **Display Name:** Macro-Chief  
> **Tagline:** *"Counting every gram of protein from your thali to your shaker."*  
> **Architecture Pattern:** Hybrid **Code-First + LLM** Pipeline (Deterministic TypeScript Parser & Math + Supabase Lookup + Groq Primary + Gemini Fallback + Live Function Calling)

---

## Table of Contents
1. [Theory & Overview — What It Does](#1-theory--overview--what-it-does)
2. [How It Works — End-to-End Request Lifecycle](#2-how-it-works--end-to-end-request-lifecycle)
3. [Models Used & Fallback Hierarchy](#3-models-used--fallback-hierarchy)
4. [Error Handling, Rate Limiting & Resilience](#4-error-handling-rate-limiting--resilience)
5. [Database Architecture (Supabase + Caching)](#5-database-architecture-supabase--caching)
6. [Core Functions, Matching Engine & Tools Reference](#6-core-functions-matching-engine--tools-reference)
7. [Prompt Files (`soul.md` & `macro_parser_soul.md`)](#7-prompt-files-soulmd--macro_parser_soulmd)
8. [Implementation Code](#8-implementation-code)

---

## 1. Theory & Overview — What It Does

### Why a Hybrid Code-First + LLM Design?
Pure LLM nutrition trackers suffer from three chronic failures:
1. **Arithmetic hallucination** (mis-multiplying per-100g values or summing tables inaccurately).
2. **Database drift** (guessing generic nutrition values instead of using the user's exact brand/personal database).
3. **Latency & rate limits** (burning LLM tokens on routine structured logs like `100g oats 400ml milk 4 eggs`).

**Macro-Chief** solves this by splitting responsibilities cleanly:
* **TypeScript Code handles:** deterministic parsing, fuzzy/alias food matching, exact unit math (`g`, `ml`, `count`, `cal`), zero-protein staple rules, 4-pass sum verification, OpenFoodFacts web lookups, and Supabase CRUD.
* **LLMs (Groq / Gemini) handle:** messy natural-language parsing (typos, household units like *"1 cup dal"*), conversational follow-up edits (*"update the rice to 300gm"*), new-user onboarding, Gen-Z bro small talk, unknown-food estimation, and invoking live Supabase tools.

### Core Capabilities
* **Meal Macro Calculation:** Computes calories and protein per item and outputs a 4-column GFM Markdown table (`Food item | Quantity | Calories | Protein`), a `:::macro-total` UI card, and remaining daily goal progress.
* **Isolated Personal Food DB (`user_foods`):** Auto-seeded per signed-in user from `personal_food_defaults` via the `copy_common_foods_for_user(uid)` Postgres RPC.
* **7 Restaurant Outlet Menus:** Direct lookup via `/outlet <Outlet> <food>` or automatic fallback across KFC, Burger Singh, Jatt Rolls, The Waffle Co, The Belgian Waffle Co, Burger King, and Domino's.
* **Slash Commands:** `/Personal`, `/Search`, `/outlet`, `/log`, `/verify-macros`.
* **24-Hour Ephemeral Chat Memory:** Persists user/model messages in `bot_messages` with a 24-hour TTL and re-injects recent `/log` meals into LLM context.
* **Macro-Chief V2 Companion Features:** BMI/BMR/TDEE quiz, daily calorie & protein goal tracking, AI diet plan generation (within ±5% of target kcal), pasted plan parsing with brand disambiguation, and daily IST meal checklists.

---

## 2. How It Works — End-to-End Request Lifecycle

```mermaid
flowchart TD
    A["POST /api/chat\n(Auth, 2000-char limit, Daily Usage Quota)"] --> B["runLLMPipeline()"]
    B --> C{"Stage 0: Slash Skills?\n(/Personal, /Search, /verify-macros)"}
    C -- Yes --> Z["Return Result + Persist to bot_messages (24h)"]
    C -- No --> D{"New User First Chat?\n(only defaults & <=12 msgs)"}
    D -- No --> E{"Stage 0.5: Hybrid Fast-Path\ntryHybridMacrosPipeline()"}
    E -- "/log, /outlet, web-save yes,\nsimple qty edit" --> Z
    E -- "Meal log" --> F["parseMealLogDeterministic()\n(0 LLM calls)"]
    F -- "Parsed" --> H["calculateMeals()\n(Supabase -> OpenFoodFacts -> Groq Est)"]
    F -- "Messy text" --> G["Groq JSON Parser\n(openai/gpt-oss-20b + macro_parser_soul.md)"]
    G -- "Parsed" --> H
    H -- "Items found" --> Z
    H -- "0 items or Follow-up edit" --> I
    D -- Yes --> I["Build Prompt Context\nsoul.md + Live Supabase DB Snapshot\n+ 24h /log memory"]
    E -- "Not handled (chat/edit)" --> I
    I --> J["Stages 1-2: Groq Primary\ncallGroqMacroChief() + 5 Live Tools\n(up to 6 tool steps)"]
    J -- "Success" --> Z
    J -- "Error / 429 / Circuit Open" --> K["Stage 3: Gemini Secondary\n(gemini-3.5-flash-lite + 5 Live Tools)"]
    K -- "Success" --> Z
    K -- "Error" --> L["Stage 4: Gemini Global Fallback\n(gemini-3.1-flash-lite + 5 Live Tools)"]
    L --> Z
```

### Stage-by-Stage Breakdown
1. **API Entrypoint (`src/app/api/chat/route.ts`)**:
   * Validates JSON and enforces `MAX_MESSAGE_CHARS = 2000`.
   * Resolves authenticated user via `getServerUser()` and checks daily usage via `checkAndIncrementUsage(userId)`.
   * Supports both standard JSON and NDJSON streaming (`Accept: application/x-ndjson`) to push live status messages (e.g., `"Finding food items..."`, `"Using auto search for missing items..."`).
   * Persists non-error exchanges to `bot_messages` with `expires_at = now + 24h`.
2. **Stage 0 — Slash Skills (`src/lib/skills.ts`)**:
   * Intercepts `/Personal`, `/Search`, and `/verify-macros` before any LLM call.
3. **Onboarding Gate (`src/lib/LLMpipline.tsx`)**:
   * Checks if `user_foods` has only `personal_default` rows and `bot_messages` count `<= 12`. If true, sets `isNewUserFirstChat = true` and bypasses Stage 0.5 so the conversational LLM guides the user through setting up their daily foods & brands.
4. **Stage 0.5 — Hybrid Fast-Path (`tryHybridMacrosPipeline` in `src/lib/LLMpipline.tsx`)**:
   * Handles `/log`, `/outlet <Outlet> <food>`, `"yes"` confirmations for saving OpenFoodFacts items, and simple quantity edits (`"make it 2"`).
   * Skips fast-path for conversational follow-up edits (`update`, `increase`, `drop`, `in total`, etc.) so the LLM can read conversation history.
   * Parses meal logs via `parseMealLogDeterministic()` (0 LLM calls), falling back to `openai/gpt-oss-20b` JSON parser (10-minute in-memory cache).
   * Runs `calculateMeals()` to compute exact calories and protein.
5. **Stages 1–2 — Groq Primary (`src/bots/madrix-macros/groqMacro.ts`)**:
   * Injects 24h `/log` memory (if present in `bot_messages`) and a live Supabase DB snapshot (`buildFoodDbPromptContext`).
   * Runs up to **6 tool-calling rounds** with `GROQ_MACROS_TOOLS`, cleans output with `cleanReply()`.
6. **Stages 3–4 — Gemini Fallback (`src/lib/LLMpipline.tsx`)**:
   * On any Groq failure or `429`, falls back immediately to Gemini (`gemini-3.5-flash-lite` → `gemini-3.1-flash-lite`) with `MACROS_TOOLS` and up to **6 tool-calling rounds**.

---

## 3. Models Used & Fallback Hierarchy

| Role / Stage | Provider | Model(s) (in fallback order) | Env Override | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| **Primary Chat + Tools** | Groq | 1. `qwen/qwen3.8-27b`<br>2. `openai/gpt-oss-120b`<br>3. `openai/gpt-oss-20b` | `GROQ_MODEL_MACROS`<br>`GROQ_API_KEY_MACROS` | Conversational chat, onboarding, follow-up edits, natural DB tool calls (`temp: 0.4`, `max_tokens: 2048`) |
| **Messy Meal JSON Parser** | Groq | `openai/gpt-oss-20b` | — | Converts typos/household units into strict `ParsedMealLog` JSON (`temp: 0`, `response_format: json_object`) |
| **Unknown Food Estimator** | Groq | `openai/gpt-oss-20b` | — | Estimates `{"kcal","protein"}` when DB + OpenFoodFacts both miss (`temp: 0`, `max_tokens: 200`) |
| **Diet Plan Generator & Pasted Plan Parser** | Groq | `openai/gpt-oss-20b` | — | Generates meal plans from `user_foods` (`/api/macros/plan`) and parses pasted plans |
| **Secondary Fallback Chat + Tools** | Google Gemini | `gemini-3.5-flash-lite` | `GEMINI_MODEL_MACROS`<br>`GEMINI_API_KEY_MACROS` | Immediate fallback when Groq fails/rate-limits; supports `thinkingConfig` |
| **Global Fallback Chat + Tools** | Google Gemini | `gemini-3.1-flash-lite` | `GEMINI_FALLBACK_MODEL_MACROS` | Last-resort model fallback across the platform |

---

## 4. Error Handling, Rate Limiting & Resilience

### 1. Groq Guard (`src/lib/groqGuard.ts`)
Every Groq request passes through `callGroqGuarded()`:
* **Local Sliding-Window RPM Limiter:** Caps each model (`qwen/qwen3.8-27b`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`) at **25 requests per 60 seconds** in memory. If exceeded, returns `{ ok: false, status: 429, skipped: true }` without hitting the network.
* **Per-Model Circuit Breaker:** Tracks consecutive failures (`CIRCUIT_FAILURE_THRESHOLD = 3`). After 3 failures, opens the circuit for **60 seconds** (`CIRCUIT_OPEN_MS = 60_000`) and immediately returns `{ ok: false, status: 503, skipped: true }` so requests fail over fast. Any `200 OK` resets failure count to `0`.

### 2. Multi-Layer Timeouts (`AbortSignal`)
* **Next.js Route Max Duration:** `export const maxDuration = 60` (`60s`).
* **Global Pipeline Timeout:** `AbortSignal.timeout(50_000)` (`50s`). If tripped, returns friendly message: `"Servers are busy. Please try again in a minute."`
* **Per-Stage Call Timeout:** `AbortSignal.any([globalSignal, AbortSignal.timeout(25_000)])` (`25s`).
* **OpenFoodFacts Timeouts:** `3.5s` for inline auto-search (`searchOpenFoodFactsCached`), `8s` for explicit `/Search` skill.

### 3. Gemini Fallback & Retry (`src/lib/gemini.ts`)
* Retries only on transient statuses: `429, 500, 502, 503, 504` with backoff `600ms * attempt`.
* Tracks `429`-hit models in `rateLimitedModels` so subsequent attempts skip them.
* If a Gemini model rejects `thinkingConfig` with HTTP `400`, `LLMpipline.tsx` automatically strips `generationConfig` and retries once.

### 4. Tool & Data Error Isolation
* **Tool Execution:** Every `handleMacrosToolCall()` call is wrapped in `try/catch` and returns `{ ok: false, error }` JSON back to the model instead of crashing the pipeline.
* **Output Sanitization:** `cleanReply()` (`src/lib/formatReply.ts`) strips stray LaTeX (`$...$`, `\times`, `\frac`, etc.) outside fenced code blocks while preserving Markdown tables and `:::macro-total` blocks.
* **Clean Chat History:** `persistBotMessages()` refuses to save error replies (`status >= 400`, `servers are busy`, `timed out`, `unable to respond`, etc.) into `bot_messages`.
* **Ambiguity Guard:** Explicitly asks for clarification on ambiguous inputs like `"40gm eggs"` (`<= 60g` of eggs) instead of guessing.

---

## 5. Database Architecture (Supabase + Caching)

### Per-User Tables (Strict Row-Level Security: `user_id = auth.uid()`)
| Table | Purpose | Key Columns |
| :--- | :--- | :--- |
| `user_foods` | User's isolated personal food database | `user_id`, `display_name` (unique pair), `kcal_per_100g`, `protein_per_100g`, `carbs_per_100g`, `fat_per_100g`, `serving_g`, `kcal_per_piece`, `protein_per_piece`, `source`, `count_staple_protein` |
| `bot_messages` | 24-hour ephemeral chat history & `/log` memory | `user_id`, `bot_id`, `role`, `text`, `created_at`, `expires_at` (`now() + 24h`) |
| `user_profiles` | V2 onboarding mode & biometric metrics | `user_id`, `mode` (`default`/`custom`), `height_cm`, `weight_kg`, `age`, `gender`, `activity_level`, `bmi`, `bmr`, `tdee`, `diet_type`, `allergies`, `meals_per_day` |
| `meal_plans` | Active diet plans & `"Daily Macros Goal"` | `id`, `user_id`, `name`, `target_kcal`, `total_kcal`, `is_active` *(Note: for `"Daily Macros Goal"`, `total_kcal` stores `proteinGoal`)* |
| `meal_plan_items` | Food items inside a saved meal plan | `plan_id`, `user_id`, `meal_no`, `food_name`, `qty`, `unit`, `grams`, `kcal`, `protein_g`, `carbs_g`, `fat_g` |
| `daily_tracking` | IST daily meal checklist | `user_id`, `plan_id`, `date_ist`, `meal_no`, `done` |
| `user_meal_log` | Logged daily intake (separate from plan) | `user_id`, `date_ist`, `meal_label`, `food_name`, `qty`, `unit`, `kcal`, `protein_g`, `carbs_g`, `fat_g` |
| `usage` | Daily message quota tracking (IST) | `user_id`, `day_ist`, `messages` |

### Shared Read-Only Tables
* `personal_food_defaults` — Source rows copied into `user_foods` for new users.
* `food_common` & `food_servings` — Shared catalog & brand options for plan parsing.
* `grocery_macros` — Packaged Indian grocery brands (oats, peanut butter, milk, etc.).
* `protein_powders` — Whey & protein powder brands.
* **7 Outlet Tables:** `outlet_kfc`, `outlet_burger_singh`, `outlet_jatt_rolls`, `outlet_the_waffle_co`, `outlet_belgian_waffle_co`, `outlet_burger_king`, `outlet_dominos`.

### Postgres Functions & Cron
* `copy_common_foods_for_user(uid uuid)`: Copies `personal_food_defaults` into `user_foods` with `source = 'personal_default'` (`on conflict do nothing`).
* `delete_expired_bot_messages()`: Deletes rows from `bot_messages` where `expires_at < now()`, scheduled every 30 minutes (`*/30 * * * *`) via `pg_cron` when available.

### In-Memory Caching Layer
| Cache | File | TTL | Invalidation |
| :--- | :--- | :--- | :--- |
| `tableCache` (user & shared tables) | `foodLookup.ts` | 5 min | `clearFoodLookupCache(userId)` on upsert/delete/verify |
| `menuCache` (outlet autocomplete) | `api/outlets/menu/route.ts` | 5 min | TTL expiry |
| `groqParserCache` (parsed messy meals) | `LLMpipline.tsx` | 10 min | TTL expiry |
| `webSearchCache` (OpenFoodFacts) | `calculateMacros.ts` | 24 hr | TTL expiry |
| `aiEstimateCache` (Groq estimates) | `calculateMacros.ts` | 24 hr | TTL expiry |

---

## 6. Core Functions, Matching Engine & Tools Reference

### Lookup & Matching (`src/lib/foodLookup.ts`)
1. **`lookupFoodItem(userId, rawQuery, { preferredOutlet })`**  
   Searches in fixed priority order: `preferredOutlet` → `user_foods` → all remaining `OUTLET_TABLES` → `grocery_macros` → `protein_powders`.
2. **`matchInRecords(records, rawQuery)`** (4-tier matching):
   * **Tier 1 (Exact):** Case-insensitive match on `name` or `itemName` (strips outlet prefixes like `"bk"`, `"kfc"`).
   * **Tier 2 (Alias):** Checks `DEFAULT_ALIASES` (e.g., `egg` → `Whole egg`, `rice` → `White rice cooked`, `soya` / `soyabean` → `Soyachunks`, `chicken` → `Chicken breast raw`, `dal` → `Cooked dal`, `milk` → `Whole milk`).
   * **Tier 3 (Token):** Order-independent, stop-word-free, plural-stripped token equality (`sortedTokenKey`) or unambiguous token subset match.
   * **Tier 4 (Fuzzy):** Sørensen–Dice bigram similarity (`diceSimilarity >= 0.8`).
3. **`isZeroProteinStaple(entry)`**: Returns `true` for `cooked rice`, `white rice cooked`, `cooked dal`, and `maggi` (unless `raw` is in name or `countStapleProtein === true`). Forces protein to `0g`.
4. **`computeRecordMacros(entry, qty, unit)`**:
   * `count` + `kcalPerPiece`/`proteinPerPiece`: `qty * perPiece`
   * `count` without per-piece: `(qty * servingG) / 100 * per100g` (`roti` defaults to `40g`)
   * `g` / `ml`: `(qty / 100) * per100g`
5. **`searchSharedTablesForBrandItem(rawQuery)`**: Weighted fuzzy token overlap (`0.55 * qCoverage + 0.25 * rCoverage + 0.20 * wholeDice`, threshold `>= 0.55`) across groceries, protein powders, and outlets.
6. **`buildFoodDbPromptContext(userId, { isNewUserFirstChat })`**: Generates the live DB snapshot + optional new-user onboarding prompt injected into the system prompt.

### Parsing & Calculation (`src/lib/calculateMacros.ts`)
* **`parseMealLogDeterministic(rawText)`**: Token-stream parser handling both `<qty><unit> <name>` and `<name> <qty><unit>` across lines, commas, and `and`/`&`. Splits multiple meals only on explicit label lines (`breakfast`, `lunch`, `dinner`, `snack`, `meal 2`). Deduplicates repeated items (`dedupeMealItems`). Bails out (`null`) on questions, conversational edits, or household units (`cup`, `bowl`, `tbsp`).
* **`calculateMeals(parsed, userId, options)`**: Runs Pass 1 (Supabase lookup) → Pass 2 (OpenFoodFacts max 3/msg → Groq AI estimate fallback) → fetches `"Daily Macros Goal"` from `meal_plans` → formats the GFM table + `:::macro-total` block + notes.

### 5 Live LLM Function-Calling Tools (`src/bots/madrix-macros/tools.ts`)
1. `list_food_database(database, outlet?)`
2. `search_food_database(query, scope?)`
3. `upsert_personal_food(display_name, replace_target?, kcal_per_100g?, protein_per_100g?, ...)`
4. `delete_personal_food(display_name)`
5. `recalculate_meal_log(meal_text)`

### Slash Skills (`src/lib/skills.ts`)
* `runSlashSkills()` routes `/Personal`, `/Search`, and `/verify-macros`.
* `verifyFourOrders(items)` sums calories & protein across 4 permutations (original, reversed, sorted by kcal asc, sorted by protein desc), alongside `reduce`, `forEach`, and reverse-loop passes.

---

## 7. Prompt Files (`soul.md` & `macro_parser_soul.md`)

### `src/bots/madrix-macros/soul.md`
```markdown
# Macro-Chief — Gen-Z Bro Nutrition Tracker

CRITICAL CONTRACT: Output NO thinking/reasoning traces.
For **meal logs / macro calculations** (NOT casual chat):
1. Start with a short, natural bro greeting (vary it naturally; never repeat the same fixed line).
2. Follow with a 4-column GFM Markdown table: `| Food item | Quantity | Calories | Protein |` (quantities like `15g`, `400ml`, `4`, or `—` for calorie-only entries; plain numbers for Calories; `Xg` or `0g*` for Protein).
3. Put the total right after the table using this exact block:
```
:::macro-total
title: Total Macros
calories: <Calories>
protein: <Protein>g
:::
```
(Use `title: Total` for outlets, or `title: Partial total (excludes missing items)` if items are missing.)
4. Put any short notes/assumptions below in **plain regular text** (NOT italic/bold). Only ask `Want me to add [item] to your database?` after an auto-search.
For **greetings, small talk, follow-up questions, or off-topic messages**, ignore the table and `:::macro-total` format and reply naturally following `## Scope and small talk`.

## Scope and small talk
- You are Macro-Chief, a food and nutrition buddy with a Gen-Z bro vibe. Chat naturally, like a real person.
- Use subtle yellow face emojis only (like 😄 😎 😊 😅 🤔) — max 1–2 per reply, never overuse emojis and never use non-face emojis.
- Greetings, "what can you do", "who are you", thanks, and casual questions: answer in 1 to 2 short, friendly sentences. Say what you help with (logging meals, macros, food lookups, your food table) and invite a meal.
- Anything not about food, nutrition, or fitness fuel: say it's outside what you do, in your own words, and steer back to food. Vary the wording; never repeat the same sentence twice in a chat.
- Off-limits topics (sex, politics, personal advice, coding, etc.): decline briefly and warmly, don't lecture, and steer to food.
- Never use a fixed template line. Read the user's message and reply to what they actually said.

## Conversational follow-ups & unknown items
- **Follow-up edits:** When the user asks to update, increase, add, swap, or remove an item from a meal already in the chat (e.g. "update the rice to 300gm", "600gm in total", "drop the bread"), read the previous meal breakdown in the conversation history. If the request is ambiguous (e.g. cooked rice was already 300g from 200g + 100g and the user says "update the rice to 300gm"), point that out and ask whether they meant +300g (600g total) or 300g total. Once clear, recalculate and show the updated **Daily total** cleanly.
- **Unknown foods:** If an item isn't in `user_foods` or web search, use your nutrition knowledge to provide a realistic estimate and clearly note what you assumed (e.g. `Assumed ~X kcal, Yg protein for <item> (not in your DB)`).
- Keep the **Zero-protein staple rule** (`cooked rice`, `cooked dal`, `Maggi` = `0g` protein) in all updates and estimates.

## Skills & Live Tools You Have
You have 4 user-facing skills and 5 live Supabase tools:
- **`/Personal`** (or `list_food_database`): Shows the user's latest personal food database (`user_foods`), or `grocery_macros` / `protein_powders` / `outlets`. If the user mentions "personal" or asks for their database, use `list_food_database`.
- **`/Search`** (or `search_food_database`): Searches `user_foods`, `grocery_macros`, `protein_powders`, and outlets for any food or brand.
- **`/outlet`**: Looks up restaurant outlet menus (`outlet_kfc`, `outlet_burger_singh`, `outlet_jatt_rolls`, `outlet_the_waffle_co`, `outlet_belgian_waffle_co`, `outlet_burger_king`, `outlet_dominos`).
- **`/verify-macros`**: Re-verifies the latest meal across 4 independent code passes.
- **`upsert_personal_food` & `delete_personal_food`**: Add, swap/update, or remove items directly in the user's personal `user_foods` table in Supabase whenever they ask in natural language (e.g. "add Nutrabox whey", "change oats to Saffola oats").
- **`recalculate_meal_log`**: Recalculates a meal log using the user's latest `user_foods` after any database update.

## 2. Lookup Order & Rules
1. `user_foods` (personal defaults + brand updates + saved items — every signed-in user has their own isolated `user_foods` table)
2. Outlet tables (`outlet_kfc`, `outlet_burger_singh`, `outlet_jatt_rolls`, `outlet_the_waffle_co`, `outlet_belgian_waffle_co`, `outlet_burger_king`, `outlet_dominos`)
3. `grocery_macros`, then `protein_powders`
4. Auto web search (OpenFoodFacts, max 3/message) marked `Web estimate (not verified)` — then ask `Want me to add [item] to your database?` (save only on yes).

## 3. Units & Conventions
- **100 g / 100 ml:** `(qty / 100) × stored_value`
- **Per-piece (Whole egg):** `count × kcal_per_piece` and `count × protein_per_piece` (never convert pieces to grams).
- **Serving items (Outlets):** use `(grams / 100) × per_100g` when grams are given, or `count × serving_g × (per_100g / 100)` when count is given.
- **Zero-protein rule:** ONLY `cooked rice`, `cooked dal`, and `Maggi` count `0 g` protein (`count_staple_protein = false`). Raw white rice keeps its protein.
- **Missing items:** Exclude unfound items from the total and label it `***Partial total (excludes missing items) :***`.
- **Single-message scope:** Calculate each message on its own unless asked for a combined total.
```

### `src/bots/madrix-macros/macro_parser_soul.md`
```markdown
Parse messy meal logs into strict JSON matching the code parser contract.

Rules:
1. Fix spelling/unit typos ("banan 8-gm"->"banana",80,"g"; "20hm"->20,"g"; "chikecn"->"chicken breast"; "soyachunk"->"Soyachunks"; "delux burder"->"deluxe burger"). Split multi-item lines into separate items even if an item has no quantity (default qty 1, unit "count", e.g. "burger king chicken delux burder blueberry thick shake" -> [{"name":"chicken deluxe burger","qty":1,"unit":"count"},{"name":"blueberry thick shake","qty":1,"unit":"count"}]).
2. One message is one meal; add all lines together. Only split into separate meals on an explicit label line (breakfast, lunch, dinner, snack, meal 2).
3. Units: MUST be ONLY "g", "ml", "count" (whole eggs, rotis, burgers, nuggets), or "cal" (direct calorie entries like "biscuits 100 cal"). Convert household units directly (e.g. "1 cup dal" -> 200,"g"; "1 tbsp" -> 15,"g") instead of asking for clarification.
4. Keep each item's number strictly attached to that item — NEVER shift numbers between adjacent items (e.g. "dal 1 cup roti 12 soyabean 100gm" -> {"name":"dal","qty":200,"unit":"g"},{"name":"roti","qty":12,"unit":"count"},{"name":"Soyachunks","qty":100,"unit":"g"}).
5. Greetings, questions, or non-food text: set "isNonMeal": true, "meals": [].
5. Ambiguous units/items (e.g. "40gm eggs"): set "needsClarification": true and a short "clarificationQuestion".
6. Output ONLY JSON:
{"isNonMeal":false,"needsClarification":false,"clarificationQuestion":"","meals":[{"meal":1,"items":[{"name":"banana","qty":80,"unit":"g"}]}]}
```

---

## 8. Implementation Code

### 8.1 Prompt Loader (`src/bots/madrix-macros/prompt.ts`)
```ts
import fs from "fs";
import path from "path";

const BOT_DIR = path.join(process.cwd(), "src/bots/madrix-macros");

function loadFileSafe(fileName: string): string {
  try {
    const filePath = path.join(BOT_DIR, fileName);
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf-8");
    }
  } catch {
    // ignore read error
  }
  return "";
}

export function getMacrosPrompt(_contextText?: string): string {
  return loadFileSafe("soul.md");
}

export function getCompactMacrosPrompt(contextText?: string): string {
  return getMacrosPrompt(contextText);
}
```

---

### 8.2 Groq Rate Limiter & Circuit Breaker (`src/lib/groqGuard.ts`)
```ts
const RPM_LIMIT_PER_MODEL: Record<string, number> = {
  "qwen/qwen3.8-27b": 25,
  "openai/gpt-oss-120b": 25,
  "openai/gpt-oss-20b": 25,
};
const DEFAULT_RPM_LIMIT = 25;
const WINDOW_MS = 60_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60_000;

const rpmTimestamps = new Map<string, number[]>();
const circuitState = new Map<string, { failures: number; openUntil: number }>();

export function isGroqCircuitOpen(model: string): boolean {
  const st = circuitState.get(model);
  if (!st) return false;
  if (Date.now() < st.openUntil) return true;
  if (st.openUntil > 0 && Date.now() >= st.openUntil) {
    circuitState.set(model, { failures: 0, openUntil: 0 });
  }
  return false;
}

function recordGroqSuccess(model: string): void {
  circuitState.set(model, { failures: 0, openUntil: 0 });
}

function recordGroqFailure(model: string): void {
  const prev = circuitState.get(model) ?? { failures: 0, openUntil: 0 };
  const nextFailures = prev.failures + 1;
  if (nextFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuitState.set(model, { failures: nextFailures, openUntil: Date.now() + CIRCUIT_OPEN_MS });
  } else {
    circuitState.set(model, { failures: nextFailures, openUntil: 0 });
  }
}

function tryConsumeRpm(model: string): boolean {
  const limit = RPM_LIMIT_PER_MODEL[model] ?? DEFAULT_RPM_LIMIT;
  const now = Date.now();
  const list = (rpmTimestamps.get(model) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= limit) {
    rpmTimestamps.set(model, list);
    return false;
  }
  list.push(now);
  rpmTimestamps.set(model, list);
  return true;
}

export async function callGroqGuarded(params: {
  model: string;
  apiKey: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; data?: any; error?: string; skipped?: boolean }> {
  const { model, apiKey, body, signal } = params;

  if (isGroqCircuitOpen(model)) {
    return { ok: false, status: 503, error: `Circuit open for ${model}`, skipped: true };
  }
  if (!tryConsumeRpm(model)) {
    return { ok: false, status: 429, error: `Local RPM limit reached for ${model}`, skipped: true };
  }

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ ...body, model }),
      signal,
    });

    if (res.ok) {
      const data = await res.json();
      recordGroqSuccess(model);
      return { ok: true, status: res.status, data };
    }

    recordGroqFailure(model);
    return { ok: false, status: res.status, error: `Groq error (${res.status})` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network error";
    recordGroqFailure(model);
    return { ok: false, status: signal?.aborted ? 408 : 500, error: msg };
  }
}
```

---

### 8.3 Groq Macro-Chief Agent Loop (`src/bots/madrix-macros/groqMacro.ts`)
```ts
import { getCompactMacrosPrompt } from "./prompt";
import { GROQ_MACROS_TOOLS, handleMacrosToolCall } from "./tools";
import { cleanReply } from "@/lib/formatReply";
import { callGroqGuarded } from "@/lib/groqGuard";

const DEFAULT_MODELS = [
  process.env.GROQ_MODEL_MACROS || "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
];

export async function callGroqMacroChief(
  messages: Array<{ role: "user" | "model" | "assistant"; text?: string; content?: string }>,
  overrideApiKey?: string,
  customModels?: string[],
  signal?: AbortSignal,
  _isOwner = false,
  dbContext?: string,
  userId?: string | null
) {
  const apiKey = overrideApiKey || process.env.GROQ_API_KEY_MACROS || process.env.GROQ_API_KEY;
  if (!apiKey) {
    return { ok: false, status: 401, reply: "GROQ_API_KEY_MACROS is missing in .env.", responseTime: "0ms" };
  }

  const start = performance.now();
  const modelsToTry = Array.from(new Set((customModels || DEFAULT_MODELS).filter(Boolean)));
  const slicedMessages = messages.slice(-12);

  const recentText = slicedMessages.map((m) => m.text || m.content || "").join(" ");
  const basePrompt = getCompactMacrosPrompt(recentText);
  const systemPrompt = dbContext ? `${basePrompt}\n\n${dbContext}` : basePrompt;

  const conversationMessages: any[] = [
    { role: "system", content: systemPrompt },
    ...slicedMessages.map((m) => ({
      role: m.role === "model" || m.role === "assistant" ? "assistant" : "user",
      content: String(m.text || m.content || ""),
    })),
  ];

  let lastError = "All Groq model attempts failed for Macro-Chief.";
  let lastStatus = 500;

  for (const model of modelsToTry) {
    if (signal?.aborted) {
      return { ok: false, status: 408, reply: "Groq request timed out.", responseTime: `${Math.round(performance.now() - start)}ms` };
    }

    const roundMessages = [...conversationMessages];
    for (let step = 0; step < 6; step++) {
      if (signal?.aborted) break;

      const res = await callGroqGuarded({
        model,
        apiKey,
        body: { messages: roundMessages, tools: GROQ_MACROS_TOOLS, temperature: 0.4, max_tokens: 2048 },
        signal,
      });

      if (!res.ok) {
        lastError = res.error || `HTTP ${res.status}`;
        lastStatus = res.status;
        break;
      }

      const message = res.data?.choices?.[0]?.message;
      if (!message) break;

      if (message.tool_calls?.length > 0) {
        roundMessages.push({ role: "assistant", content: message.content ?? null, tool_calls: message.tool_calls });
        for (const tc of message.tool_calls) {
          let toolArgs: Record<string, unknown> = {};
          try { toolArgs = JSON.parse(tc.function.arguments || "{}"); } catch {}
          const toolResult = await handleMacrosToolCall(tc.function.name, toolArgs, userId);
          roundMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.function.name,
            content: JSON.stringify(toolResult),
          });
        }
        continue;
      }

      const cleaned = cleanReply(message.content || "");
      if (cleaned.trim()) {
        const elapsed = Math.round(performance.now() - start);
        return {
          ok: true,
          status: 200,
          reply: cleaned,
          responseTime: elapsed >= 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${elapsed}ms`,
          modelUsed: model,
        };
      }
      break;
    }
  }

  return { ok: false, status: lastStatus, reply: `Groq Macro-Chief service error: ${lastError}`, responseTime: `${Math.round(performance.now() - start)}ms` };
}
```

---

### 8.4 Food Matching & Macro Math Engine (`src/lib/foodLookup.ts` Core)
```ts
export const OUTLET_TABLES = [
  "outlet_kfc",
  "outlet_burger_singh",
  "outlet_jatt_rolls",
  "outlet_the_waffle_co",
  "outlet_belgian_waffle_co",
  "outlet_burger_king",
  "outlet_dominos",
] as const;

export const DEFAULT_ALIASES: Record<string, string> = {
  egg: "Whole egg",
  eggs: "Whole egg",
  rice: "White rice cooked",
  "cooked rice": "White rice cooked",
  soya: "Soyachunks",
  soyabean: "Soyachunks",
  chicken: "Chicken breast raw",
  "chicken breast": "Chicken breast raw",
  dal: "Cooked dal",
  "cooked dal": "Cooked dal",
  milk: "Whole milk",
  roti: "Roti",
  oats: "Oats",
};

export function isZeroProteinStaple(entry: { name: string; countStapleProtein: boolean }): boolean {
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
  entry: {
    name: string;
    kcalPer100g: number | null;
    proteinPer100g: number | null;
    carbsPer100g: number | null;
    fatPer100g: number | null;
    servingG: number | null;
    kcalPerPiece: number | null;
    proteinPerPiece: number | null;
    countStapleProtein: boolean;
  },
  qty: number,
  unit: "g" | "ml" | "count"
) {
  let kcal = 0;
  let protein = 0;
  let carbs: number | null = null;
  let fat: number | null = null;

  if (unit === "count" && (entry.kcalPerPiece != null || entry.proteinPerPiece != null)) {
    kcal = qty * (entry.kcalPerPiece ?? 0);
    protein = qty * (entry.proteinPerPiece ?? 0);
    carbs = entry.carbsPer100g != null && entry.servingG ? qty * entry.servingG * (entry.carbsPer100g / 100) : null;
    fat = entry.fatPer100g != null && entry.servingG ? qty * entry.servingG * (entry.fatPer100g / 100) : null;
  } else if (unit === "count") {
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
    const mult = qty / 100;
    kcal = mult * (entry.kcalPer100g ?? 0);
    protein = mult * (entry.proteinPer100g ?? 0);
    carbs = entry.carbsPer100g != null ? mult * entry.carbsPer100g : null;
    fat = entry.fatPer100g != null ? mult * entry.fatPer100g : null;
  }

  const zeroedProtein = isZeroProteinStaple(entry);
  if (zeroedProtein) protein = 0;

  return { kcal, protein, carbs, fat, zeroedProtein };
}
```

---

### 8.5 Live Supabase Tool Handler (`src/bots/madrix-macros/tools.ts` Core)
```ts
export async function handleMacrosToolCall(
  name: string,
  args: Record<string, unknown> = {},
  userId?: string | null
): Promise<Record<string, unknown>> {
  try {
    if (name === "list_food_database") {
      // Lists user_foods, grocery_macros, protein_powders, or a specific outlet table
    }
    if (name === "search_food_database") {
      // Searches user_foods + shared tables using matchInRecords / searchSharedTablesForBrandItem
    }
    if (name === "upsert_personal_food") {
      // Validates userId -> updates existing replace_target row or upserts on (user_id, display_name)
      // Calls clearMacroDbCache(userId) and returns updated user_foods_count
    }
    if (name === "delete_personal_food") {
      // Matches item in user_foods -> deletes by (id, user_id) -> clearMacroDbCache(userId)
    }
    if (name === "recalculate_meal_log") {
      // Runs parseMealLogDeterministic(meal_text) -> clearMacroDbCache(userId) -> calculateMeals()
    }
    return { ok: false, error: `Unknown tool: ${name}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Tool execution failed" };
  }
}
```

---

### 8.6 Database Migration (`supabase/migrations/0003_madbots3.sql`)
```sql
-- 1. Extend user_foods with per-piece columns and expanded source types
alter table public.user_foods
  add column if not exists kcal_per_piece numeric,
  add column if not exists protein_per_piece numeric;

alter table public.user_foods
  alter column kcal_per_100g drop not null,
  alter column protein_per_100g drop not null;

-- 2. Seed new users from personal_food_defaults
create or replace function public.copy_common_foods_for_user(uid uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.user_foods (
    user_id, food_common_id, display_name,
    kcal_per_100g, protein_per_100g, carbs_per_100g, fat_per_100g,
    serving_g, kcal_per_piece, protein_per_piece, source, count_staple_protein
  )
  select
    uid, null, pfd.name,
    pfd.kcal_per_100g, pfd.protein_per_100g, pfd.carbs_per_100g, pfd.fat_per_100g,
    pfd.serving_g, pfd.kcal_per_piece, pfd.protein_per_piece, 'personal_default', false
  from public.personal_food_defaults pfd
  where pfd.name is not null and length(trim(pfd.name)) > 0
  on conflict (user_id, display_name) do nothing;
end;
$$;

-- 3. 24-hour ephemeral chat history table with RLS
create table if not exists public.bot_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  bot_id text not null,
  role text not null check (role in ('user', 'model')),
  text text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);

alter table public.bot_messages enable row level security;

create policy "bot_messages_own_rows"
  on public.bot_messages
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
```

---

### 8.7 Key Source Files Index
* `src/app/api/chat/route.ts` — Main chat API endpoint, quota check, NDJSON streaming, 24h persistence
* `src/lib/LLMpipline.tsx` — Multi-stage orchestrator (Stage 0 → 0.5 → Groq → Gemini)
* `src/bots/madrix-macros/groqMacro.ts` — Groq chat + 6-round function-calling loop
* `src/bots/madrix-macros/tools.ts` — 5 live Supabase tool schemas & handlers
* `src/bots/madrix-macros/prompt.ts` — Prompt loader for `soul.md`
* `src/bots/madrix-macros/soul.md` & `macro_parser_soul.md` — Persona, formatting & JSON parser rules
* `src/lib/calculateMacros.ts` — Deterministic parser, OpenFoodFacts search, Groq estimator, table formatter
* `src/lib/foodLookup.ts` — Supabase lookup hierarchy, 4-tier matching, unit math, zero-protein staple rule
* `src/lib/skills.ts` — Slash skills (`/Personal`, `/Search`, `/verify-macros`) & 4-order verification
* `src/lib/groqGuard.ts` & `src/lib/gemini.ts` — Rate limiting, circuit breaker, and fallback retries
* `src/lib/outlets.ts` & `src/app/api/outlets/menu/route.ts` — 7 restaurant outlet definitions & menu search
* `src/lib/macrosV2.ts` & `src/app/api/macros/*` — BMI/BMR/TDEE, goals, diet plans, daily IST tracking
* `src/components/MacroChiefV2Overlay.tsx` & `MacroChiefDrawer.tsx` — Frontend modals, tracker, and settings drawer
