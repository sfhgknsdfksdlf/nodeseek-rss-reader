// Low-overhead structured run logging.
//
// Platform logs already carry the authoritative `cpuTimeMs`/`outcome`/`requestId`
// for every invocation. In-workload timers do not advance during pure-CPU work,
// so this module deliberately emits only one small JSON line per invocation:
// success is sampled at 5%, every non-"ok" outcome is kept. No post bodies,
// tokens, emails, chat ids, or GUID lists ever enter these fields.
export type RunRole = "cron" | "consumer";

export type RunFieldValue = number | string | boolean | null;

export interface RunContext {
  runId: string;
  role: RunRole;
  firstInIsolate: boolean;
  fields: Record<string, RunFieldValue>;
}

// Approximates "this isolate is handling its first event", not a precise cold
// start: a Workers isolate may be reused for many invocations.
let firstInIsolate = true;

export function noteFirstInIsolate(): boolean {
  const isFirst = firstInIsolate;
  firstInIsolate = false;
  return isFirst;
}

export function createRunContext(role: RunRole, isFirstInIsolate: boolean): RunContext {
  return { runId: crypto.randomUUID(), role, firstInIsolate: isFirstInIsolate, fields: {} };
}

export function shouldEmitRunLog(outcome: string, random: number): boolean {
  if (outcome !== "ok") return true;
  return random < 0.05;
}

// Cron timing snapshots are one D1 write each: healthy crons sample
// deterministically once per 50 minute-based triggers; failures and browser
// retries are always recorded.
export const CRON_TIMING_SAMPLE_INTERVAL = 50;

export function shouldRecordCronTiming(force: boolean, scheduledTime: number): boolean {
  if (force) return true;
  if (!Number.isFinite(scheduledTime)) return false;
  return Math.floor(scheduledTime / 60000) % CRON_TIMING_SAMPLE_INTERVAL === 0;
}

export interface CronTimingForceInput {
  ok: boolean;
  strategy?: string;
}

export function shouldForceCronTiming(input: CronTimingForceInput): boolean {
  return !input.ok || input.strategy === "browser";
}

export function emitRunLog(ctx: RunContext, outcome: string, failureStage?: string | null): void {
  if (!shouldEmitRunLog(outcome, Math.random())) return;
  const payload: Record<string, RunFieldValue> = {
    event: "run",
    role: ctx.role,
    syncRunId: ctx.runId,
    firstInIsolate: ctx.firstInIsolate,
    outcome
  };
  if (failureStage !== undefined && failureStage !== null) payload.failureStage = failureStage;
  for (const [key, value] of Object.entries(ctx.fields)) {
    if (value !== null) payload[key] = value;
  }
  console.log(JSON.stringify(payload));
}
