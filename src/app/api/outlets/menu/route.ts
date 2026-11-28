import { NextResponse } from "next/server";
import { OUTLET_TABLES, type OutletTableName } from "@/lib/foodLookup";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export interface OutletMenuItem {
  id: string;
  name: string;
  item: string | null;
  kcalPer100g: number | null;
  proteinPer100g: number | null;
  servingG: number | null;
}

const MENU_CACHE_TTL_MS = 5 * 60 * 1000;
const menuCache = new Map<OutletTableName, { rows: OutletMenuItem[]; expiresAt: number }>();

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const table = searchParams.get("table") as OutletTableName | null;
  const q = (searchParams.get("q") || "").trim().toLowerCase();

  if (!table || !OUTLET_TABLES.includes(table)) {
    return NextResponse.json({ items: [] }, { status: 400 });
  }

  let rows: OutletMenuItem[] | undefined;
  const cached = menuCache.get(table);
  if (cached && Date.now() < cached.expiresAt) {
    rows = cached.rows;
  } else {
    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase
      .from(table)
      .select("id, name, item, kcal_per_100g, protein_per_100g, serving_g")
      .order("name", { ascending: true });

    if (error) {
      return NextResponse.json({ items: [], error: error.message }, { status: 500 });
    }

    rows = (data || []).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      item: r.item ? String(r.item) : null,
      kcalPer100g: r.kcal_per_100g != null ? Number(r.kcal_per_100g) : null,
      proteinPer100g: r.protein_per_100g != null ? Number(r.protein_per_100g) : null,
      servingG: r.serving_g != null ? Number(r.serving_g) : null,
    }));
    menuCache.set(table, { rows, expiresAt: Date.now() + MENU_CACHE_TTL_MS });
  }

  const tokens = q.split(/\s+/).filter(Boolean);
  const filtered =
    tokens.length === 0
      ? rows.slice(0, 12)
      : rows
          .filter((r) => {
            const hay = `${r.name} ${r.item || ""}`.toLowerCase();
            return tokens.every((tok) => hay.includes(tok));
          })
          .slice(0, 12);

  return NextResponse.json({ items: filtered });
}
