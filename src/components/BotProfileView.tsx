"use client";
import type { Bot } from "@/lib/bots";

const BOT_BIOS: Record<string, string> = {
  "madrix-macros": `Your Gen-Z nutrition buddy. Drop what you ate, get the macros, no fluff.

Log meals in plain text, like "eggs whole 4 and 150g rice". Macro-Chief finds each food in your table, adds up calories and protein, and tells you what's missing. Typos are fine, and unknown foods get searched automatically.

Built on your own food data: personal defaults, outlet menus (KFC, Burger Singh, Jatt Rolls, Dominos and more), groceries and protein powders.

Food, nutrition and macros only. Ask anything else and you'll get a friendly nudge back to your plate.`,
  "bhima-coach":
    "Old-school akhada strength & conditioning coach. Helps you hit new PRs, track BMI, structure progressive overload, and dial in high-protein desi khurak.",
  "madrix-codes":
    "Sharp full-stack engineering & debugging partner. Helps diagnose tricky bugs, refactor messy code, and ship clean architecture fast.",
  "madrix-rehab":
    "Calm sports physiotherapist focused on sustainable injury recovery, joint mobility drills, and pain-free exercise substitutions.",
};

interface BotProfileViewProps {
  bot: Bot;
  onBack: () => void;
}

export function BotProfileView({ bot, onBack }: BotProfileViewProps) {
  const bio =
    BOT_BIOS[bot.id] ||
    bot.customConfig?.soul?.trim() ||
    bot.tagline;

  return (
    <div
      data-testid="bot-profile-page"
      className="fixed inset-0 z-50 flex flex-col bg-[var(--ui-bg)] madbots-graph-grid overflow-y-auto animate-in fade-in slide-in-from-right-4 duration-200"
    >
      {/* Top Navigation Bar */}
      <header className="relative z-10 shrink-0 pt-safe px-4 py-3 flex items-center gap-3 border-b border-[var(--ui-border)] bg-[var(--ui-card)]/90 dark:bg-black/90 backdrop-blur-md">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to chat"
          className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--ui-text)] hover:bg-zinc-500/10 transition-colors cursor-pointer active:scale-95"
        >
          <span className="material-symbols-outlined text-[21px]">arrow_back</span>
        </button>
        <span className="font-bold text-[15px] text-[var(--ui-text)] font-headline">
          Profile
        </span>
      </header>

      {/* Discord-style Profile Card */}
      <main className="relative z-10 flex-1 px-4 pt-5 pb-10 max-w-md w-full mx-auto">
        <div className="rounded-[22px] overflow-hidden border border-[var(--ui-border)] bg-[var(--ui-card)] dark:bg-[#111214] shadow-xl">
          {/* Banner */}
          <div
            className="h-24 w-full"
            style={{
              background: `linear-gradient(135deg, ${bot.color}, ${bot.color}88 60%, #111214)`,
            }}
          />

          {/* Overlapping Avatar + Online Dot */}
          <div className="px-4 pb-5">
            <div className="relative -mt-11 mb-3 w-fit">
              {bot.avatar ? (
                <img
                  src={bot.avatar}
                  alt={bot.name}
                  className="w-20 h-20 rounded-full object-cover border-[5px] border-[var(--ui-card)] dark:border-[#111214] shadow-md"
                />
              ) : (
                <div
                  className="w-20 h-20 rounded-full flex items-center justify-center font-black text-white text-3xl border-[5px] border-[var(--ui-card)] dark:border-[#111214] shadow-md"
                  style={{ background: bot.color }}
                >
                  {bot.initial}
                </div>
              )}
              <span
                className="absolute bottom-1 right-1 w-5 h-5 rounded-full bg-[#23a55a] border-[3px] border-[var(--ui-card)] dark:border-[#111214]"
                title="Online"
              />
            </div>

            {/* Name + APP badge + handle */}
            <div className="flex items-center gap-2">
              <h1 className="text-[20px] font-extrabold tracking-tight text-[var(--ui-text)] font-headline">
                {bot.name}
              </h1>
              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-[5px] bg-[#5865F2] text-white text-[10px] font-bold tracking-wide uppercase leading-none">
                <span className="material-symbols-outlined text-[11px]">check</span>
                APP
              </span>
            </div>
            <p className="text-[12.5px] text-[var(--ui-muted)] font-medium mt-0.5">
              @{bot.name.toLowerCase()}
            </p>

            {/* Discord-style About Me Box */}
            <div className="mt-4 rounded-2xl bg-[var(--ui-sheet)] dark:bg-[#1e1f22] border border-[var(--ui-border)] p-3.5 space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-[var(--ui-muted)]">
                About Me
              </div>
              <p className="text-[13px] leading-relaxed text-[var(--ui-text)] whitespace-pre-line">
                {bio}
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
