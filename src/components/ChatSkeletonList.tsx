"use client";

interface ChatSkeletonListProps {
  botId?: string;
  botAvatar?: string | null;
  botInitial?: string;
  botColor?: string;
  userAvatar?: string | null;
}

export function ChatSkeletonList({
  botId,
  botAvatar,
  botInitial,
  botColor,
  userAvatar,
}: ChatSkeletonListProps) {
  const isMacro = botId === "madrix-macros";
  const isBhima = botId === "bhima-coach";

  const botCardBg = isMacro
    ? "bg-[#ecfdf5]/85 dark:bg-emerald-500/12 border-l-[3px] border-l-emerald-500 backdrop-blur-md"
    : isBhima
    ? "bg-[#fff7ed]/85 dark:bg-orange-500/12 border-l-[3px] border-l-orange-500 backdrop-blur-md"
    : "bg-[#ebf3ff]/85 dark:bg-blue-500/12 border-l-[3px] border-l-[#0066ff] backdrop-blur-md";

  const botBarStrong = isMacro
    ? "bg-emerald-200/80 dark:bg-emerald-400/25"
    : isBhima
    ? "bg-orange-200/80 dark:bg-orange-400/25"
    : "bg-[#cfe1ff] dark:bg-blue-400/25";

  const botBarSoft = isMacro
    ? "bg-emerald-100 dark:bg-emerald-400/15"
    : isBhima
    ? "bg-orange-100 dark:bg-orange-400/15"
    : "bg-[#d9e8ff] dark:bg-blue-400/15";

  const renderUserDp = () =>
    userAvatar ? (
      <img
        src={userAvatar}
        alt="You"
        className="w-9 h-9 rounded-full object-cover shrink-0 opacity-85 ring-1 ring-zinc-300 dark:ring-zinc-600"
      />
    ) : (
      <div className="w-9 h-9 rounded-full bg-zinc-300/90 dark:bg-zinc-700 text-zinc-600 dark:text-zinc-300 flex items-center justify-center shrink-0">
        <span className="material-symbols-outlined text-[19px]">person</span>
      </div>
    );

  const renderBotDp = () =>
    botAvatar ? (
      <img
        src={botAvatar}
        alt="Bot"
        className="w-9 h-9 rounded-full object-cover shrink-0 opacity-85 ring-1 ring-zinc-300 dark:ring-zinc-600"
      />
    ) : (
      <div
        className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-white text-sm shrink-0 opacity-85"
        style={{ background: botColor || (isMacro ? "#10b981" : isBhima ? "#f97316" : "#0066ff") }}
      >
        {botInitial || <span className="material-symbols-outlined text-[18px]">smart_toy</span>}
      </div>
    );

  const pairs = [
    { userLines: ["w-[88%]", "w-[62%]"], botLines: ["w-[94%]", "w-[80%]", "w-[68%]", "w-[45%]"] },
    { userLines: ["w-[74%]"], botLines: ["w-[90%]", "w-[82%]", "w-[58%]"] },
    { userLines: ["w-[84%]", "w-[50%]"], botLines: ["w-[92%]", "w-[76%]", "w-[64%]", "w-[40%]"] },
    { userLines: ["w-[68%]"], botLines: ["w-[86%]", "w-[70%]"] },
  ];

  return (
    <div
      data-testid="chat-skeleton-list"
      aria-label="Loading chat messages"
      role="status"
      className="flex flex-col gap-2 w-full min-h-full pb-10 animate-pulse"
    >
      <div className="flex justify-center my-1">
        <div className="h-4 w-24 rounded-full bg-zinc-200/80 dark:bg-zinc-800" />
      </div>

      {pairs.map((pair, pIdx) => (
        <div key={pIdx} className="flex flex-col gap-2">
          {/* User message skeleton */}
          <div className="w-full rounded-r-xl rounded-l-[4px] p-3 bg-[#f2f3f5]/85 dark:bg-zinc-500/15 border-l-[3px] border-l-zinc-400 dark:border-l-zinc-500 backdrop-blur-md flex items-start gap-3">
            {renderUserDp()}
            <div className="flex-1 space-y-2.5 pt-0.5">
              <div className="flex items-center gap-2">
                <div className="h-3.5 w-14 rounded bg-zinc-300/90 dark:bg-zinc-700" />
                <div className="h-3 w-12 rounded bg-zinc-200 dark:bg-zinc-700/70" />
              </div>
              {pair.userLines.map((w, lIdx) => (
                <div key={lIdx} className={`h-4 ${w} rounded bg-zinc-300/70 dark:bg-zinc-700/80`} />
              ))}
            </div>
          </div>

          {/* Bot message skeleton */}
          <div className={`w-full rounded-r-xl rounded-l-[4px] p-3 flex items-start gap-3 ${botCardBg}`}>
            {renderBotDp()}
            <div className="flex-1 space-y-2.5 pt-0.5">
              <div className="flex items-center gap-2">
                <div className={`h-3.5 w-24 rounded ${botBarStrong}`} />
                <div className={`h-3.5 w-10 rounded ${botBarSoft}`} />
                <div className={`h-3 w-12 rounded ${botBarSoft}`} />
              </div>
              <div className="space-y-2">
                {pair.botLines.map((w, lIdx) => (
                  <div
                    key={lIdx}
                    className={`h-4 ${w} rounded ${lIdx === 0 ? botBarStrong : botBarSoft}`}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
