import {
  computeRecordMacros,
  matchInRecords,
  type FoodRecord,
} from "@/lib/foodLookup";
import {
  MACRO_GREETINGS,
  fetchDailyMacrosGoalLine,
  formatMacroTotalBlock,
  formatProteinGrams,
} from "@/lib/calculateMacros";
import type { LlmResult, MealItem, MealState } from "@/lib/macroOps/types";

export type RenderOptions = {
  records?: FoodRecord[];
  goalLine?: string | null;
  skipGoalFetch?: boolean;
};

type Row = {
  name: string;
  qtyCell: string;
  kcal: number;
  protein: number;
  proteinCell: string;
  estimated: boolean;
};

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function findRecord(item: MealItem, records: FoodRecord[]): FoodRecord | null {
  if (item.foodId) {
    const byId = records.find((r) => r.id === item.foodId);
    if (byId) return byId;
  }
  return matchInRecords(records, item.name)?.entry ?? null;
}

function qtyCellFor(item: MealItem): string {
  return item.unit === "count" ? String(item.qty) : `${item.qty}${item.unit}`;
}

export function computeRows(state: MealState, records: FoodRecord[]): Row[] {
  const rows: Row[] = [];
  for (const item of state.items) {
    if (item.unit === "cal" || item.source === "calorie_entry") {
      rows.push({
        name: item.name,
        qtyCell: "—",
        kcal: Math.round(item.estKcal ?? item.qty),
        protein: 0,
        proteinCell: "0g*",
        estimated: false,
      });
      continue;
    }

    if (item.source === "table") {
      const rec = findRecord(item, records);
      if (!rec) {
        rows.push({
          name: item.name,
          qtyCell: qtyCellFor(item),
          kcal: Math.round(item.estKcal ?? 0),
          protein: round1(item.estProtein ?? 0),
          proteinCell: `~${formatProteinGrams(round1(item.estProtein ?? 0))}g`,
          estimated: true,
        });
        continue;
      }
      const unit: "g" | "ml" | "count" = item.unit === "ml" ? "ml" : item.unit === "count" ? "count" : "g";
      const calc = computeRecordMacros(rec, item.qty, unit);
      const protein = round1(calc.protein);
      rows.push({
        name: rec.name,
        qtyCell: qtyCellFor(item),
        kcal: Math.round(calc.kcal),
        protein,
        proteinCell: calc.zeroedProtein ? "0g*" : `${formatProteinGrams(protein)}g`,
        estimated: false,
      });
      continue;
    }

    const kcal = Math.round(item.estKcal ?? 0);
    const protein = round1(item.estProtein ?? 0);
    const isEstimate = item.source === "estimate" || item.source === "web";
    rows.push({
      name: item.name,
      qtyCell: qtyCellFor(item),
      kcal,
      protein,
      proteinCell: `${isEstimate ? "~" : ""}${formatProteinGrams(protein)}g`,
      estimated: isEstimate,
    });
  }
  return rows;
}

export async function renderMeal(
  state: MealState,
  userId: string | null | undefined,
  llmResult: Pick<LlmResult, "greeting" | "assumptions">,
  options: RenderOptions = {}
): Promise<string> {
  const records = options.records ?? [];
  const rows = computeRows(state, records);

  // Totals are the sum of the visible rounded rows so they always match the table.
  const totalKcal = rows.reduce((s, r) => s + r.kcal, 0);
  const totalProtein = round1(rows.reduce((s, r) => s + r.protein, 0));

  const greetingFromLlm = llmResult.greeting?.trim();
  const greeting =
    greetingFromLlm && greetingFromLlm.length > 0
      ? greetingFromLlm
      : MACRO_GREETINGS[(rows.length + totalKcal) % MACRO_GREETINGS.length];

  let goalLine: string | null = options.goalLine ?? null;
  if (goalLine == null && !options.skipGoalFetch && userId) {
    goalLine = await fetchDailyMacrosGoalLine(userId, totalKcal, totalProtein);
  }

  const lines: string[] = [
    greeting,
    "",
    "| Food item | Quantity | Calories | Protein |",
    "| :--- | :--- | :--- | :--- |",
    ...rows.map(
      (r) => `| ${r.name} | ${r.qtyCell} | ${r.estimated ? "~" : ""}${r.kcal} | ${r.proteinCell} |`
    ),
    "",
    ...formatMacroTotalBlock({ title: "Total Macros", totalKcal, totalProtein, goalLine }),
  ];

  const notes = llmResult.assumptions.map((a) => a.trim()).filter(Boolean);
  if (notes.length > 0) lines.push("", ...notes);

  const estimatedNames = rows.filter((r) => r.estimated).map((r) => r.name);
  if (estimatedNames.length > 0) {
    lines.push("");
    for (const n of estimatedNames) {
      lines.push(`Estimated – want me to add ${n} to your database?`);
    }
  }

  return lines.join("\n");
}
