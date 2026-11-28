import type { OutletTableName } from "@/lib/foodLookup";

export interface OutletOption {
  label: string;
  table: OutletTableName;
  aliases: string[];
}

export const OUTLET_OPTIONS: OutletOption[] = [
  { label: "KFC", table: "outlet_kfc", aliases: ["kfc", "kentucky"] },
  { label: "Burger Singh", table: "outlet_burger_singh", aliases: ["burger singh", "bs"] },
  { label: "Jatt Rolls", table: "outlet_jatt_rolls", aliases: ["jatt rolls", "jatt", "rolls"] },
  { label: "The Waffle Co", table: "outlet_the_waffle_co", aliases: ["the waffle co", "waffle co", "twc"] },
  {
    label: "The Belgian Waffle Co",
    table: "outlet_belgian_waffle_co",
    aliases: ["the belgian waffle co", "belgian waffle", "bwc"],
  },
  { label: "Burger King", table: "outlet_burger_king", aliases: ["burger king", "bk", "whopper"] },
  { label: "Domino's", table: "outlet_dominos", aliases: ["dominos", "domino's", "domino"] },
];

export function filterOutlets(query: string): OutletOption[] {
  const q = query.toLowerCase().trim();
  if (!q) return OUTLET_OPTIONS;
  return OUTLET_OPTIONS.filter(
    (o) =>
      o.label.toLowerCase().includes(q) ||
      o.aliases.some((a) => a.includes(q) || q.includes(a))
  );
}

/**
 * Parses "/outlet <Outlet> <food query>" into { outlet, foodQuery }.
 * Matches longer outlet names first (e.g. "The Belgian Waffle Co" before "The Waffle Co").
 */
export function parseOutletCommand(rawText: string): {
  outlet: OutletOption | null;
  foodQuery: string;
} | null {
  const trimmed = rawText.trim();
  const m = trimmed.match(/^\/outlet\b\s*([\s\S]*)$/i);
  if (!m) return null;

  const rest = m[1].trim();
  if (!rest) return { outlet: null, foodQuery: "" };

  const sortedByLen = [...OUTLET_OPTIONS].sort((a, b) => b.label.length - a.label.length);
  const restLower = rest.toLowerCase();

  for (const o of sortedByLen) {
    const candidates = [o.label.toLowerCase(), ...o.aliases].sort((a, b) => b.length - a.length);
    for (const cand of candidates) {
      if (restLower === cand || restLower.startsWith(`${cand} `)) {
        return {
          outlet: o,
          foodQuery: rest.slice(cand.length).trim(),
        };
      }
    }
  }

  return { outlet: null, foodQuery: rest };
}
