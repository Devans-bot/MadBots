"use client";

import { useEffect, useState } from "react";
import { LEVELS, type Level } from "@/lib/bots";
import { useSettings } from "@/lib/settings";

interface MacroChiefDrawerProps {
  onClose: () => void;
}

const LEVEL_LABELS: Record<Level, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
};

export function MacroChiefDrawer({ onClose }: MacroChiefDrawerProps) {
  const { s, setLevel } = useSettings();
  const currentLevel = s.levels["madrix-macros"] ?? "medium";

  const [kcalGoal, setKcalGoal] = useState("2600");
  const [proteinGoal, setProteinGoal] = useState("160");
  const [savingGoal, setSavingGoal] = useState(false);
  const [goalSavedMsg, setGoalSavedMsg] = useState<string | null>(null);

  const [chiefMode, setChiefMode] = useState<"default" | "custom">("default");
  const [savingMode, setSavingMode] = useState(false);
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    Promise.all([
      fetch("/api/macros/goal").then((r) => (r.ok ? r.json() : null)),
      fetch("/api/macros/profile").then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([g, p]) => {
        if (g?.kcalGoal != null) setKcalGoal(String(g.kcalGoal));
        if (g?.proteinGoal != null) setProteinGoal(String(g.proteinGoal));
        if (p?.profile?.mode === "custom" || p?.profile?.mode === "default") {
          setChiefMode(p.profile.mode);
        }
      })
      .catch(() => {});
  }, []);

  const handleSaveGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGoal(true);
    setGoalSavedMsg(null);
    try {
      const r = await fetch("/api/macros/goal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kcalGoal: Number(kcalGoal),
          proteinGoal: Number(proteinGoal),
        }),
      });
      if (r.ok) {
        setGoalSavedMsg("Saved!");
        setTimeout(() => setGoalSavedMsg(null), 2000);
      }
    } finally {
      setSavingGoal(false);
    }
  };

  const handleModeChange = async (mode: "default" | "custom") => {
    setChiefMode(mode);
    setSavingMode(true);
    try {
      await fetch("/api/macros/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
    } finally {
      setSavingMode(false);
    }
  };

  const handleClearChat = async () => {
    setClearing(true);
    try {
      await fetch("/api/chat/history?botId=madrix-macros", { method: "DELETE" });
      window.dispatchEvent(
        new CustomEvent("madbots:clear-chat", { detail: { botId: "madrix-macros" } })
      );
      onClose();
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col justify-end bg-black/45 backdrop-blur-xs">
      <div className="absolute inset-0" onClick={onClose} />
      <div className="relative z-10 w-full max-w-3xl mx-auto rounded-t-[24px] bg-[var(--ui-card)] border-t border-[var(--ui-border)] shadow-2xl p-5 pb-8 space-y-5 animate-in slide-in-from-bottom duration-200 max-h-[85dvh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[20px] text-emerald-500">tune</span>
            <h3 className="text-[16px] font-bold text-[var(--ui-text)] font-headline">
              Macro-Chief Options
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--ui-muted)] hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* 1. Thinking Level */}
        <div className="space-y-2">
          <div className="text-[12px] font-bold uppercase tracking-wider text-[var(--ui-muted)]">
            Thinking Level
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            {LEVELS.map((lv) => {
              const active = currentLevel === lv;
              return (
                <button
                  key={lv}
                  type="button"
                  onClick={() => setLevel("madrix-macros", lv)}
                  className={`py-2 px-2 rounded-xl text-[12px] font-semibold border transition-colors cursor-pointer ${
                    active
                      ? "bg-[#0066ff] border-[#0066ff] text-white"
                      : "bg-[var(--ui-sheet)] border-[var(--ui-border)] text-[var(--ui-text)] hover:border-zinc-400"
                  }`}
                >
                  {LEVEL_LABELS[lv]}
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. Daily Macros Goal */}
        <form onSubmit={handleSaveGoal} className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-bold uppercase tracking-wider text-[var(--ui-muted)]">
              Daily Macros Goal
            </span>
            {goalSavedMsg && (
              <span className="text-[11.5px] font-semibold text-emerald-500">{goalSavedMsg}</span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] text-[var(--ui-muted)] mb-1">Calories (kcal)</label>
              <input
                type="number"
                min={1}
                required
                value={kcalGoal}
                onChange={(e) => setKcalGoal(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-[var(--ui-border)] bg-[var(--ui-sheet)] text-[13.5px] text-[var(--ui-text)] focus:outline-none focus:ring-2 focus:ring-[#0066ff]/40"
              />
            </div>
            <div>
              <label className="block text-[11px] text-[var(--ui-muted)] mb-1">Protein (g)</label>
              <input
                type="number"
                min={0}
                step="0.1"
                required
                value={proteinGoal}
                onChange={(e) => setProteinGoal(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-[var(--ui-border)] bg-[var(--ui-sheet)] text-[13.5px] text-[var(--ui-text)] focus:outline-none focus:ring-2 focus:ring-[#0066ff]/40"
              />
            </div>
          </div>
          <button
            type="submit"
            disabled={savingGoal}
            className="w-full py-2 rounded-xl bg-[#0066ff] hover:bg-[#0052cc] text-white text-[12.5px] font-bold cursor-pointer disabled:opacity-50"
          >
            {savingGoal ? "Saving..." : "Save Daily Goal"}
          </button>
        </form>

        {/* 3. Chief Mode (Default or Custom) */}
        <div className="space-y-2">
          <div className="text-[12px] font-bold uppercase tracking-wider text-[var(--ui-muted)]">
            Chief Mode
          </div>
          <div className="grid grid-cols-2 gap-2">
            {(["default", "custom"] as const).map((m) => {
              const active = chiefMode === m;
              return (
                <button
                  key={m}
                  type="button"
                  disabled={savingMode}
                  onClick={() => handleModeChange(m)}
                  className={`py-2 px-3 rounded-xl text-[12.5px] font-semibold border capitalize transition-colors cursor-pointer ${
                    active
                      ? "bg-emerald-500/15 border-emerald-500 text-emerald-600 dark:text-emerald-400"
                      : "bg-[var(--ui-sheet)] border-[var(--ui-border)] text-[var(--ui-text)] hover:border-zinc-400"
                  }`}
                >
                  {m} Mode
                </button>
              );
            })}
          </div>
        </div>

        {/* 4. Clear Chat with Delete Icon */}
        <button
          type="button"
          disabled={clearing}
          onClick={handleClearChat}
          className="w-full py-2.5 px-3 rounded-xl border border-red-500/30 bg-red-500/10 hover:bg-red-500/15 text-red-500 text-[13px] font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors disabled:opacity-50"
        >
          <span className="material-symbols-outlined text-[18px]">delete</span>
          <span>{clearing ? "Clearing..." : "Clear Chat"}</span>
        </button>
      </div>
    </div>
  );
}
