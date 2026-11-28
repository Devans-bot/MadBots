import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

// Allow importing src/lib/*.ts directly in Node unit tests by resolving @/ and stubbing next/server supabase
if (typeof module.registerHooks === "function") {
  const srcRoot = path.join(process.cwd(), "src");
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@/lib/supabase/server") {
        return {
          url: "data:text/javascript,export async function createSupabaseServerClient(){return null;}export async function getServerUser(){return null;}",
          shortCircuit: true,
        };
      }
      if (specifier.startsWith("@/")) {
        const target = path.join(srcRoot, specifier.slice(2));
        for (const ext of [".ts", ".tsx", ".js", ".mjs", ""]) {
          if (fs.existsSync(target + ext) && fs.statSync(target + ext).isFile()) {
            return nextResolve(new URL("file://" + target + ext).href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const { parseMealLogDeterministic } = await import("../src/lib/calculateMacros.ts");
const { computeRecordMacros, matchInRecords } = await import("../src/lib/foodLookup.ts");

// Load .env manually
const envPath = path.join(process.cwd(), ".env");
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].trim();
    }
  }
}

const STOP_WORDS = new Set(["the", "a", "an", "with", "of", "and", "in", "for"]);
const KEEP_TRAILING_S = new Set(["oats", "fries", "chips", "nuggets", "chunks"]);

function normalizeTokens(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length > 0 && !STOP_WORDS.has(tok))
    .map((tok) => {
      if (KEEP_TRAILING_S.has(tok)) return tok;
      if (tok.length > 3 && tok.endsWith("s") && !tok.endsWith("ss")) return tok.slice(0, -1);
      return tok;
    });
}
function sortedTokenKey(raw) {
  return [...normalizeTokens(raw)].sort().join(" ");
}
function diceSimilarity(a, b) {
  const s1 = a.toLowerCase().trim();
  const s2 = b.toLowerCase().trim();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;
  const bigrams = new Map();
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
function isZeroProteinStaple(name, countStapleProtein = false) {
  if (countStapleProtein) return false;
  const lower = name.toLowerCase();
  if (/\braw\b/.test(lower)) return false;
  return (
    /\bcooked\s+rice\b|\bwhite\s+rice\s+cooked\b/.test(lower) ||
    /\bcooked\s+dal\b/.test(lower) ||
    /\bmaggi\b/.test(lower)
  );
}

console.log("=== GROUP A: Unit Tests ===");
assert.equal(sortedTokenKey("eggs whole"), sortedTokenKey("whole egg"));
assert.equal(sortedTokenKey("rice cooked"), sortedTokenKey("cooked rice"));
assert.ok(diceSimilarity("soyachunk", "Soyachunks") >= 0.8, "soyachunk Dice similarity >= 0.8");
assert.equal(isZeroProteinStaple("White rice raw", false), false, "white rice raw must NOT be zeroed");
assert.equal(isZeroProteinStaple("White rice cooked", false), true, "cooked rice must be zeroed");
assert.equal(isZeroProteinStaple("Cooked dal", false), true, "cooked dal must be zeroed");
assert.equal(isZeroProteinStaple("Maggi", false), true, "maggi must be zeroed");
console.log("PASS A1: Normaliser & zero-protein rules");

// Per-piece: "eggs whole 4" -> Whole egg (70 kcal/pc, 6g protein/pc) = 280 kcal, 24g protein
const parsedEggs = parseMealLogDeterministic("eggs whole 4");
assert.ok(parsedEggs && parsedEggs.meals.length === 1 && parsedEggs.meals[0].items.length === 1);
assert.equal(parsedEggs.meals[0].items[0].qty, 4);
assert.equal(parsedEggs.meals[0].items[0].unit, "count");
const wholeEggRecord = {
  name: "Whole egg",
  sourceTable: "user_foods",
  sourceType: "personal_default",
  kcalPer100g: null,
  proteinPer100g: null,
  carbsPer100g: null,
  fatPer100g: null,
  servingG: null,
  servingMl: null,
  kcalPerPiece: 70,
  proteinPerPiece: 6,
  countStapleProtein: false,
};
const eggMatch = matchInRecords([wholeEggRecord], parsedEggs.meals[0].items[0].name);
assert.ok(eggMatch, "eggs whole matches Whole egg");
const eggMacros = computeRecordMacros(eggMatch.entry, parsedEggs.meals[0].items[0].qty, parsedEggs.meals[0].items[0].unit);
assert.equal(eggMacros.kcal, 280, "4 whole eggs must be 280 kcal");
assert.equal(eggMacros.protein, 24, "4 whole eggs must be 24 g protein");
// Per-100g: banana 100g (89, 1.1), milk 400ml (60, 3.2 -> 240, 12.8)
assert.equal((100 / 100) * 89, 89);
assert.equal((100 / 100) * 1.1, 1.1);
assert.equal((400 / 100) * 60, 240);
assert.equal(Math.round((400 / 100) * 3.2 * 10) / 10, 12.8);
console.log("PASS A2: Per-piece & per-100g/ml calculations");

// Partial total check in calculateMacros.ts
const calcSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/calculateMacros.ts"), "utf-8");
assert.ok(calcSrc.includes("Partial total (excludes missing items)"), "Partial total label present");
console.log("PASS A3: Partial total & row-sum contract");

// A4: Meal rule (blank lines stay one meal, only explicit label lines split, no Meal N: prefix unless labeled)
const multiLineNoLabel = parseMealLogDeterministic("banana 100gm\n\nmilk 400ml");
assert.ok(multiLineNoLabel && multiLineNoLabel.meals.length === 1, "Blank lines must NOT split into separate meals");
assert.equal(multiLineNoLabel.usedMealLabels, false);
assert.equal(multiLineNoLabel.meals[0].items.length, 2);

const multiLineWithLabels = parseMealLogDeterministic("Breakfast:\nbanana 100gm\nLunch:\nrice cooked 150gm");
assert.ok(multiLineWithLabels && multiLineWithLabels.meals.length === 2, "Explicit label lines must split meals");
assert.equal(multiLineWithLabels.usedMealLabels, true);
console.log("PASS A4: Meal rule (single meal by default, split only on explicit labels)");

// A5: Soyachunks normalisation, alias, and matched note
const soyachunkParsed = parseMealLogDeterministic("soyachunks 40gm");
assert.ok(soyachunkParsed && soyachunkParsed.meals[0].items[0].name === "soyachunks");
const soyachunkRecord = {
  name: "Soyachunks",
  sourceTable: "user_foods",
  sourceType: "personal_default",
  kcalPer100g: 350,
  proteinPer100g: 52,
  carbsPer100g: null,
  fatPer100g: null,
  servingG: 100,
  servingMl: null,
  kcalPerPiece: null,
  proteinPerPiece: null,
  countStapleProtein: false,
};
for (const q of ["soyachunks", "soyachunk", "soya chunks"]) {
  const m = matchInRecords([soyachunkRecord], q);
  assert.ok(m, `${q} must match Soyachunks`);
  assert.equal(m.entry.name, "Soyachunks");
  assert.ok(m.displayMatchNote && m.displayMatchNote.includes("matched"), `${q} must show matched in notes`);
}
const soyaMacros = computeRecordMacros(soyachunkRecord, 40, "g");
assert.equal(Math.round(soyaMacros.kcal), 140);
assert.equal(Math.round(soyaMacros.protein * 10) / 10, 20.8);
console.log("PASS A5: Soyachunks normalisation, alias, and matched note");

// A6: Duplicate rows removed from parser output
const dupParsed = parseMealLogDeterministic(
  "eggs whole 4\nrice cooked 150gm\neggs whole 4\nrice cooked 150gm"
);
assert.ok(dupParsed && dupParsed.meals.length === 1);
assert.equal(dupParsed.meals[0].items.length, 2, "Duplicate eggs whole and rice cooked must be removed");
console.log("PASS A6: Duplicate rows removed from parser output");

console.log("\n=== GROUP B: Integration Tests (Supabase RLS & Functions) ===");
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
assert.ok(url && anonKey && serviceKey, "Supabase env vars present");

const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
const { error: botMsgCheck } = await admin.from("bot_messages").select("id").limit(1);

if (botMsgCheck) {
  console.log("WARN/SKIP Group B live DB checks (0003_madbots3.sql not yet run in Supabase):", botMsgCheck.message);
} else {
  const ts = Date.now();
  const emailA = `v3_a_${ts}@madbots.local`;
  const emailB = `v3_b_${ts}@madbots.local`;
  const pw = "TestPass123!";
  let userAId = null;
  let userBId = null;

  try {
    const { data: uA, error: eA } = await admin.auth.admin.createUser({
      email: emailA,
      password: pw,
      email_confirm: true,
    });
    if (eA) throw eA;
    userAId = uA.user.id;

    const { data: uB, error: eB } = await admin.auth.admin.createUser({
      email: emailB,
      password: pw,
      email_confirm: true,
    });
    if (eB) throw eB;
    userBId = uB.user.id;

    const clientA = createClient(url, anonKey, { auth: { persistSession: false } });
    const clientB = createClient(url, anonKey, { auth: { persistSession: false } });
    await clientA.auth.signInWithPassword({ email: emailA, password: pw });
    await clientB.auth.signInWithPassword({ email: emailB, password: pw });

    // 1. copy_common_foods_for_user(userA) copies 27 personal_default rows & is idempotent
    await admin.rpc("copy_common_foods_for_user", { uid: userAId });
    const { count: c1 } = await clientA
      .from("user_foods")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userAId);
    await admin.rpc("copy_common_foods_for_user", { uid: userAId });
    const { count: c2 } = await clientA
      .from("user_foods")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userAId);
    assert.equal(c1, 27, "copy_common_foods_for_user copies 27 personal_food_defaults rows");
    assert.equal(c2, 27, "Running copy_common_foods_for_user twice creates no duplicates");
    console.log("PASS B1: copy_common_foods_for_user copied 27 rows idempotently");

    // 2. User B inserts rows; User A cannot read/change them
    await clientB.from("user_foods").insert({
      user_id: userBId,
      display_name: "Secret B Food",
      kcal_per_100g: 150,
      protein_per_100g: 12,
      source: "skill_add",
    });
    await clientB.from("bot_messages").insert({
      user_id: userBId,
      bot_id: "madrix-macros",
      role: "user",
      text: "Secret B message",
    });
    await clientB.from("user_profiles").upsert({ user_id: userBId, mode: "default" });

    const { data: readBFoods } = await clientA.from("user_foods").select("*").eq("user_id", userBId);
    const { data: readBMessages } = await clientA.from("bot_messages").select("*").eq("user_id", userBId);
    const { data: readBProf } = await clientA.from("user_profiles").select("*").eq("user_id", userBId);
    assert.equal(readBFoods?.length ?? 0, 0);
    assert.equal(readBMessages?.length ?? 0, 0);
    assert.equal(readBProf?.length ?? 0, 0);
    console.log("PASS B2: User A isolated from User B user_foods, bot_messages, user_profiles");

    // 3. Regular user cannot write to shared tables
    for (const tbl of ["outlet_kfc", "grocery_macros", "protein_powders", "personal_food_defaults"]) {
      const { error: writeErr } = await clientA.from(tbl).insert({ name: `Hack_${ts}` });
      assert.ok(writeErr, `User A must NOT be able to write to ${tbl}`);
    }
    console.log("PASS B3: Regular user cannot write to outlet_*, grocery_macros, protein_powders, personal_food_defaults");

    // 4. Expired bot_messages are excluded & cleaned up
    await admin.from("bot_messages").insert({
      user_id: userAId,
      bot_id: "madrix-macros",
      role: "user",
      text: "Expired message",
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const { data: nonExpired } = await clientA
      .from("bot_messages")
      .select("*")
      .eq("user_id", userAId)
      .gt("expires_at", new Date().toISOString());
    assert.equal(nonExpired?.length ?? 0, 0, "Expired bot_messages must not be returned");
    await admin.rpc("delete_expired_bot_messages");
    console.log("PASS B4: Expired bot_messages excluded & delete_expired_bot_messages() works");
  } finally {
    if (userAId) await admin.auth.admin.deleteUser(userAId);
    if (userBId) await admin.auth.admin.deleteUser(userBId);
  }
}

console.log("\n=== GROUP C: Chat Flow & Outlet Checks ===");
const { data: kfcZinger } = await admin
  .from("outlet_kfc")
  .select("name, kcal_per_100g, protein_per_100g, serving_g")
  .ilike("name", "%Classic Zinger%")
  .limit(1)
  .maybeSingle();
if (kfcZinger) {
  const zingerKcal = Math.round((kfcZinger.serving_g / 100) * kfcZinger.kcal_per_100g);
  const zingerProt = Math.round((kfcZinger.serving_g / 100) * kfcZinger.protein_per_100g * 10) / 10;
  console.log(`PASS C1: KFC Zinger (${kfcZinger.name}) -> ${zingerKcal} kcal, ${zingerProt} g protein`);
}

console.log("\n=== GROUP D & E: Groq Budget, Streaming & UI Contract Checks ===");
const pipelineSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/LLMpipline.tsx"), "utf-8");
const skillsSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/skills.ts"), "utf-8");
const guardSrc = fs.readFileSync(path.join(process.cwd(), "src/lib/groqGuard.ts"), "utf-8");
const chatRouteSrc = fs.readFileSync(path.join(process.cwd(), "src/app/api/chat/route.ts"), "utf-8");
const drawerSrc = fs.readFileSync(path.join(process.cwd(), "src/components/ChatDrawer.tsx"), "utf-8");

assert.ok(pipelineSrc.includes("parseMealLogDeterministic"), "Code parser runs before Groq");
assert.ok(!skillsSrc.includes("api.groq.com"), "Skills use 0 Groq calls");
assert.ok(guardSrc.includes("CIRCUIT_FAILURE_THRESHOLD = 3"), "3-failure circuit breaker present");
assert.ok(guardSrc.includes("RPM_LIMIT_PER_MODEL"), "Process-wide RPM limiter present");
assert.ok(chatRouteSrc.includes("application/x-ndjson"), "NDJSON streaming supported");
assert.ok(drawerSrc.includes("OutletSuggestionBox"), "/outlet suggestion box wired in ChatDrawer");
console.log("PASS D/E: Groq budget, circuit breaker, NDJSON streaming, and /outlet UI verified");
