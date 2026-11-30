"use client";

const SKILL_COLOR_MAP: Record<string, string> = {
  "/log": "text-emerald-600 dark:text-emerald-400",
  "/outlet": "text-sky-600 dark:text-sky-400",
  "/Add": "text-blue-600 dark:text-blue-400",
  "/Update": "text-amber-600 dark:text-amber-400",
  "/Search": "text-purple-600 dark:text-purple-400",
  "/verify-macros": "text-rose-600 dark:text-rose-400",
};

interface SkillBadgeProps {
  skill: string;
  onClear: () => void;
}

export function SkillBadge({ skill, onClear }: SkillBadgeProps) {
  const colorCls = SKILL_COLOR_MAP[skill] || "text-[#0066ff] dark:text-sky-400";
  return (
    <span
      data-testid="selected-skill-badge"
      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 mb-1 rounded-md bg-zinc-200/85 dark:bg-[#14161c] border border-zinc-300/70 dark:border-white/10 text-[11px] font-bold shrink-0 select-none"
    >
      <span className={colorCls}>{skill}</span>
      <button
        type="button"
        onClick={onClear}
        aria-label={`Remove ${skill} skill`}
        className="text-[var(--ui-muted)] hover:text-[var(--ui-text)] leading-none cursor-pointer flex items-center"
      >
        <span className="material-symbols-outlined text-[11px]">close</span>
      </button>
    </span>
  );
}
