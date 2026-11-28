import fs from "fs";
import path from "path";

const BOT_DIR = path.join(process.cwd(), "src/bots/madrix-macros");

function loadFileSafe(fileName: string): string {
  try {
    const filePath = path.join(BOT_DIR, fileName);
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, "utf-8");
    }
  } catch {
    // ignore read error
  }
  return "";
}

export function getMacrosPrompt(_contextText?: string): string {
  const soul = loadFileSafe("soul.md");
  return soul;
}

/**
 * Lean, high-density system prompt generator for Groq API calls.
 * Uses the user's updated soul.md and personal food database directly.
 */
export function getCompactMacrosPrompt(contextText?: string): string {
  return getMacrosPrompt(contextText);
}
