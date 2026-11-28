"use client";

import { useEffect, useState } from "react";
import { filterOutlets, parseOutletCommand, type OutletOption } from "@/lib/outlets";
import type { OutletMenuItem } from "@/app/api/outlets/menu/route";

export function useOutletSuggestions(text: string, dismissed: boolean) {
  const trimmed = text;
  const isOutletPrefix = /^\/outlet\b/i.test(trimmed);
  if (!isOutletPrefix || dismissed) {
    return { open: false, options: [] as OutletOption[] };
  }

  const parsed = parseOutletCommand(trimmed);
  // If user already picked a valid outlet and added a trailing space to type food, hide the brand box
  if (parsed?.outlet && /^\/outlet\s+.+\s/i.test(trimmed)) {
    return { open: false, options: [] as OutletOption[] };
  }

  const queryAfterOutlet = trimmed.replace(/^\/outlet\s*/i, "");
  const options = filterOutlets(queryAfterOutlet);
  return { open: options.length > 0, options };
}

const clientMenuCache = new Map<string, OutletMenuItem[]>();

export function useOutletMenuSuggestions(text: string, dismissed: boolean) {
  const parsed = /^\/outlet\b/i.test(text) ? parseOutletCommand(text) : null;
  const hasTrailingSpaceAfterOutlet = Boolean(parsed?.outlet && /^\/outlet\s+.+\s/i.test(text));
  const activeOutlet = hasTrailingSpaceAfterOutlet && !dismissed ? parsed!.outlet! : null;

  const rawFoodQuery = parsed?.foodQuery ?? "";
  const qtyMatch = rawFoodQuery.match(/^(\d+(?:\.\d+)?\s+)(.*)$/);
  const qtyPrefix = qtyMatch ? qtyMatch[1] : "";
  const searchQuery = (qtyMatch ? qtyMatch[2] : rawFoodQuery).trim().toLowerCase();

  const [tableRows, setTableRows] = useState<OutletMenuItem[]>([]);

  useEffect(() => {
    if (!activeOutlet) {
      setTableRows([]);
      return;
    }
    const cached = clientMenuCache.get(activeOutlet.table);
    if (cached) {
      setTableRows(cached);
      return;
    }
    let cancelled = false;
    fetch(`/api/outlets/menu?table=${encodeURIComponent(activeOutlet.table)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled) return;
        const items: OutletMenuItem[] = Array.isArray(d?.items) ? d.items : [];
        // Fetch full list with empty q? Route returns top 12 when q is empty, so also cache or query when typing
        setTableRows(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeOutlet?.table]);

  useEffect(() => {
    if (!activeOutlet) return;
    let cancelled = false;
    fetch(
      `/api/outlets/menu?table=${encodeURIComponent(activeOutlet.table)}&q=${encodeURIComponent(searchQuery)}`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled) return;
        const items: OutletMenuItem[] = Array.isArray(d?.items) ? d.items : [];
        if (!searchQuery && items.length > 0) {
          clientMenuCache.set(activeOutlet.table, items);
        }
        setTableRows(items);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeOutlet?.table, searchQuery]);

  if (!activeOutlet) {
    return {
      open: false,
      outlet: null as OutletOption | null,
      items: [] as OutletMenuItem[],
      qtyPrefix: "",
    };
  }

  const tokens = searchQuery.split(/\s+/).filter(Boolean);
  const filtered =
    tokens.length === 0
      ? tableRows.slice(0, 12)
      : tableRows
          .filter((r) => {
            const hay = `${r.name} ${r.item || ""}`.toLowerCase();
            return tokens.every((tok) => hay.includes(tok));
          })
          .slice(0, 12);

  return {
    open: filtered.length > 0,
    outlet: activeOutlet,
    items: filtered,
    qtyPrefix,
  };
}

interface OutletSuggestionBoxProps {
  options: OutletOption[];
  selectedIndex: number;
  onSelect: (outlet: OutletOption) => void;
  onDismiss: () => void;
}

export function OutletSuggestionBox({
  options,
  selectedIndex,
  onSelect,
  onDismiss,
}: OutletSuggestionBoxProps) {
  if (options.length === 0) return null;

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onDismiss} />
      <div
        role="listbox"
        aria-label="Outlet suggestions"
        data-testid="outlet-suggestion-box"
        className="relative z-50 mb-1 w-full max-w-full rounded-2xl bg-white/95 dark:bg-[#1e2028]/95 backdrop-blur-xl border border-zinc-200/90 dark:border-white/15 shadow-[0_10px_30px_rgba(0,0,0,0.12)] p-1.5 space-y-0.5 max-h-52 overflow-y-auto"
      >
        <div className="px-2.5 py-1 text-[10.5px] font-bold uppercase tracking-wider text-[var(--ui-muted)] flex items-center justify-between">
          <span>Select Outlet</span>
          <span className="text-[10px] font-normal">↑↓ · Enter · Esc</span>
        </div>
        {options.map((outlet, idx) => {
          const active = idx === selectedIndex;
          return (
            <button
              key={outlet.table}
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => onSelect(outlet)}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-left cursor-pointer transition-colors ${
                active
                  ? "bg-[#0066ff]/12 text-[#0066ff]"
                  : "hover:bg-zinc-100 dark:hover:bg-white/10 text-[var(--ui-text)]"
              }`}
            >
              <span className="text-[12.5px] font-bold truncate">{outlet.label}</span>
              <span className="text-[10.5px] text-[var(--ui-muted)] truncate shrink-0">
                /outlet {outlet.label}
              </span>
            </button>
          );
        })}
      </div>
    </>
  );
}

interface OutletMenuSuggestionBoxProps {
  outletLabel: string;
  items: OutletMenuItem[];
  selectedIndex: number;
  onSelect: (item: OutletMenuItem) => void;
  onDismiss: () => void;
}

export function OutletMenuSuggestionBox({
  outletLabel,
  items,
  selectedIndex,
  onSelect,
  onDismiss,
}: OutletMenuSuggestionBoxProps) {
  if (items.length === 0) return null;

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onDismiss} />
      <div
        role="listbox"
        aria-label={`${outletLabel} menu items`}
        data-testid="outlet-menu-suggestion-box"
        className="relative z-50 mb-1 w-full max-w-full rounded-2xl bg-white/95 dark:bg-[#1e2028]/95 backdrop-blur-xl border border-zinc-200/90 dark:border-white/15 shadow-[0_10px_30px_rgba(0,0,0,0.12)] p-1.5 space-y-0.5 max-h-52 overflow-y-auto"
      >
        <div className="px-2.5 py-1 text-[10.5px] font-bold uppercase tracking-wider text-[var(--ui-muted)] flex items-center justify-between">
          <span>{outletLabel} Menu</span>
          <span className="text-[10px] font-normal">↑↓ · Enter · Esc</span>
        </div>
        {items.map((item, idx) => {
          const active = idx === selectedIndex;
          const kcalPerServing =
            item.kcalPer100g != null && item.servingG != null
              ? Math.round((item.kcalPer100g * item.servingG) / 100)
              : item.kcalPer100g != null
                ? Math.round(item.kcalPer100g)
                : null;
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={active}
              onClick={() => onSelect(item)}
              className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-left cursor-pointer transition-colors ${
                active
                  ? "bg-[#0066ff]/12 text-[#0066ff]"
                  : "hover:bg-zinc-100 dark:hover:bg-white/10 text-[var(--ui-text)]"
              }`}
            >
              <span className="text-[12.5px] font-semibold truncate">{item.name}</span>
              {kcalPerServing != null && (
                <span className="text-[10.5px] text-[var(--ui-muted)] truncate shrink-0">
                  {kcalPerServing} kcal{item.servingG ? ` / ${item.servingG}g` : " / 100g"}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}
