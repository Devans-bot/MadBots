const RPM_LIMIT_PER_MODEL: Record<string, number> = {
  "qwen/qwen3.8-27b": 25,
  "openai/gpt-oss-120b": 25,
  "openai/gpt-oss-20b": 25,
};
const DEFAULT_RPM_LIMIT = 25;
const WINDOW_MS = 60_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_OPEN_MS = 60_000;

const rpmTimestamps = new Map<string, number[]>();
const circuitState = new Map<string, { failures: number; openUntil: number }>();

export function resetGroqGuardState(): void {
  rpmTimestamps.clear();
  circuitState.clear();
}

export function isGroqCircuitOpen(model: string): boolean {
  const st = circuitState.get(model);
  if (!st) return false;
  if (Date.now() < st.openUntil) return true;
  if (st.openUntil > 0 && Date.now() >= st.openUntil) {
    circuitState.set(model, { failures: 0, openUntil: 0 });
  }
  return false;
}

function recordGroqSuccess(model: string): void {
  circuitState.set(model, { failures: 0, openUntil: 0 });
}

function recordGroqFailure(model: string): void {
  const prev = circuitState.get(model) ?? { failures: 0, openUntil: 0 };
  const nextFailures = prev.failures + 1;
  if (nextFailures >= CIRCUIT_FAILURE_THRESHOLD) {
    circuitState.set(model, { failures: nextFailures, openUntil: Date.now() + CIRCUIT_OPEN_MS });
    console.warn(`[GroqCircuit] Opened circuit for ${model} for 60s after ${nextFailures} failures`);
  } else {
    circuitState.set(model, { failures: nextFailures, openUntil: 0 });
  }
}

function tryConsumeRpm(model: string): boolean {
  const limit = RPM_LIMIT_PER_MODEL[model] ?? DEFAULT_RPM_LIMIT;
  const now = Date.now();
  const list = (rpmTimestamps.get(model) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= limit) {
    rpmTimestamps.set(model, list);
    return false;
  }
  list.push(now);
  rpmTimestamps.set(model, list);
  return true;
}

export async function callGroqGuarded(params: {
  model: string;
  apiKey: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; status: number; data?: any; error?: string; skipped?: boolean }> {
  const { model, apiKey, body, signal } = params;

  if (isGroqCircuitOpen(model)) {
    console.warn(`[GroqCall] model=${model} status=CIRCUIT_OPEN skipped=true`);
    return { ok: false, status: 503, error: `Circuit open for ${model}`, skipped: true };
  }

  if (!tryConsumeRpm(model)) {
    console.warn(`[GroqCall] model=${model} status=RPM_LIMIT skipped=true`);
    return { ok: false, status: 429, error: `Local RPM limit reached for ${model}`, skipped: true };
  }

  try {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ ...body, model }),
      signal,
    });

    if (res.ok) {
      const data = await res.json();
      const usage = data?.usage;
      const tokensStr = usage
        ? `prompt=${usage.prompt_tokens ?? 0},completion=${usage.completion_tokens ?? 0},total=${usage.total_tokens ?? 0}`
        : "unknown";
      console.log(`[GroqCall] model=${model} status=${res.status} tokens=(${tokensStr})`);
      recordGroqSuccess(model);
      return { ok: true, status: res.status, data };
    }

    const errText = await res.text().catch(() => "");
    console.error(`[GroqCall] model=${model} status=${res.status} error=${errText.slice(0, 160)}`);
    recordGroqFailure(model);
    return { ok: false, status: res.status, error: `Groq error (${res.status})` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Network error";
    console.error(`[GroqCall] model=${model} status=500 error=${msg.slice(0, 160)}`);
    recordGroqFailure(model);
    return { ok: false, status: signal?.aborted ? 408 : 500, error: msg };
  }
}
