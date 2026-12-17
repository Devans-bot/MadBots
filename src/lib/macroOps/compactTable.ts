import {
  getUserFoodsList,
  onFoodLookupCacheClear,
  type FoodRecord,
} from "@/lib/foodLookup";

export type CompactTable = {
  text: string;
  idMap: Map<string, FoodRecord>;
  records: FoodRecord[];
};

const COMPACT_TTL_MS = 5 * 60 * 1000;
const compactCache = new Map<string, { table: CompactTable; expiresAt: number }>();

function num(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "0";
  return String(Math.round(n * 100) / 100);
}

function compareNames(a: FoodRecord, b: FoodRecord): number {
  const c = a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  if (c !== 0) return c;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function formatLine(shortId: string, r: FoodRecord): string {
  if (r.kcalPerPiece != null || r.proteinPerPiece != null) {
    return `${shortId}|${r.name}|pc|${num(r.kcalPerPiece)}|${num(r.proteinPerPiece)}`;
  }
  const isRoti = r.name.toLowerCase() === "roti";
  if ((r.servingG != null && r.servingG > 0) || isRoti) {
    const srv = r.servingG != null && r.servingG > 0 && !(isRoti && r.servingG === 100) ? r.servingG : 40;
    return `${shortId}|${r.name}|pc${num(srv)}g|${num(r.kcalPer100g)}|${num(r.proteinPer100g)}`;
  }
  return `${shortId}|${r.name}|100g|${num(r.kcalPer100g)}|${num(r.proteinPer100g)}`;
}

/** Pure + deterministic: same records => byte-identical text (keeps prompt caching effective). */
export function formatCompactTableFromRecords(records: FoodRecord[]): CompactTable {
  const sorted = [...records].sort(compareNames);
  const idMap = new Map<string, FoodRecord>();
  const lines: string[] = [];
  sorted.forEach((r, i) => {
    const shortId = `f${i + 1}`;
    idMap.set(shortId, r);
    lines.push(formatLine(shortId, r));
  });
  return { text: lines.join("\n"), idMap, records: sorted };
}

export function clearCompactTableCache(userId?: string): void {
  if (!userId) compactCache.clear();
  else compactCache.delete(userId);
}

onFoodLookupCacheClear(clearCompactTableCache);

export async function buildCompactTable(userId: string): Promise<CompactTable> {
  const cached = compactCache.get(userId);
  if (cached && Date.now() < cached.expiresAt) return cached.table;
  const rows = await getUserFoodsList(userId);
  const table = formatCompactTableFromRecords(rows);
  compactCache.set(userId, { table, expiresAt: Date.now() + COMPACT_TTL_MS });
  return table;
}
