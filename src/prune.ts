// Reader capacity probe and read_states(post_id) index state machine.
// Phase A keeps diagnostics/settings and index build/verify/recovery only:
// there is no capacity deletion, lease, candidate cursor, quota reservation,
// FTS orphan cleanup, or full-database fallback here.
import type { DbPruneIndexState, Env } from "./types";
import { consumeQuery } from "./query-budget";
import type { QueryBudget } from "./query-budget";

export const DB_PRUNE_FREE_DEFAULT_LIMIT_MB = 480;
export const DB_PRUNE_PAID_DEFAULT_LIMIT_MB = 9850;
export const DB_PRUNE_PAID_TARGET_MB = 9000;
export const DB_PRUNE_DEFAULT_LIMIT_MB = DB_PRUNE_FREE_DEFAULT_LIMIT_MB;
export const DB_PRUNE_MIN_LIMIT_MB = 100;
export const DB_PRUNE_MAX_LIMIT_MB = 9850;
export const DB_PRUNE_HYSTERESIS_BYTES = 30_000_000;
export const D1_FREE_MAX_CAPACITY_MB = 500;
export const D1_PAID_MAX_CAPACITY_MB = 10000;
export const D1_FIVE_POST_MARGIN_MB = 2;

// 0014 index state machine. `sync_state.db_prune_index_state` stores exactly
// "0"/"1"/"2"; a missing row is read as "0" and is never written just to
// normalize. State 1 pauses normal work while recovery/verification runs.
export const DB_PRUNE_INDEX_STATE_KEY = "db_prune_index_state";
export const READ_STATES_INDEX_NAME = "idx_read_states_post_id";
export const READ_STATES_INDEX_DDL = "CREATE INDEX IF NOT EXISTS idx_read_states_post_id ON read_states(post_id);";

// A state-1 holder covers a 15-minute Workers cron wall-clock lifetime with
// margin. An unparseable timestamp is never treated as evidence it exited.
export const DB_PRUNE_INDEX_HOLDER_MAX_AGE_MS = 16 * 60 * 1000;
export const DB_PRUNE_CLAIM_QUERY_RESERVE = 16;

const STATE_LAST_ERROR_KEY = "db_prune_last_error";

export interface IndexStateSnapshot {
  value: DbPruneIndexState;
  raw: string;
  updatedAt: string;
  present: boolean;
  invalid: boolean;
}

export interface CronStateSnapshot {
  indexState: IndexStateSnapshot;
  // Row-existence semantics match the preflight snapshot.
  firstSyncDone: boolean;
}

export interface IndexVerification {
  ok: boolean;
  reason: string;
}

export interface IndexBuildOutcome {
  state: DbPruneIndexState;
  error: string;
}

export type ClaimIndexBuildStatus = "claimed" | "not-claimed" | "unknown";

export interface ClaimIndexBuildResult {
  status: ClaimIndexBuildStatus;
  token: string | null;
}

export interface IndexRecoveryResult {
  state: IndexStateSnapshot;
  paused: boolean;
  error: string;
}

export interface PruneSettings {
  paidPlan: boolean;
  limitMb: number;
}

export function clampDbPruneLimitMb(value: unknown, paid = false): number {
  const fallback = paid ? DB_PRUNE_PAID_DEFAULT_LIMIT_MB : DB_PRUNE_FREE_DEFAULT_LIMIT_MB;
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string" && !value.trim()) return fallback;
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(DB_PRUNE_MAX_LIMIT_MB, Math.max(DB_PRUNE_MIN_LIMIT_MB, number));
}

/**
 * Legacy upgrade path without a migration: an explicit integer string "450"
 * (the pre-480 free default) is effective 480. An admin re-saving 450 writes
 * "450.0" via encodePruneLimitMb, which is no longer treated as the legacy row.
 */
export function decodeStoredPruneLimitMb(value: unknown, paid = false): number {
  return value === "450" ? 480 : clampDbPruneLimitMb(value, paid);
}

export function encodePruneLimitMb(value: unknown, paid = false): string {
  const mb = clampDbPruneLimitMb(value, paid);
  return mb === 450 ? "450.0" : String(mb);
}

export function pruneThresholds(limitMb: number, paid = false): { limitBytes: number; targetBytes: number } {
  const limitBytes = limitMb * 1_000_000;
  // A paid target above the trigger would loop one batch per minute.
  const targetBytes = paid && limitMb > DB_PRUNE_PAID_TARGET_MB
    ? DB_PRUNE_PAID_TARGET_MB * 1_000_000
    : Math.max(0, limitBytes - DB_PRUNE_HYSTERESIS_BYTES);
  return { limitBytes, targetBytes };
}

export function isPruneWindow(date: Date = new Date()): boolean {
  return date.getUTCHours() === 23 && date.getUTCMinutes() >= 30;
}

export function utcDayString(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Near-capacity feed-cap decision: cap new posts to 5 only once the database is
 * strictly above the plan's max capacity minus the 2MB margin. An unknown plan
 * uses the paid boundary so it never caps a database that might still have room.
 */
export function decideMaxNewPosts(input: { sizeBytes: number | null; paid: boolean | null }): number | undefined {
  const sizeBytes = input.sizeBytes;
  if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return undefined;
  const threshold = input.paid === false ? 498_000_000 : 9_998_000_000;
  return sizeBytes > threshold ? 5 : undefined;
}

export function decodeIndexSnapshot(value: string | null, updatedAt: string | null, present: boolean): IndexStateSnapshot {
  if (!present) return { value: "0", raw: "", updatedAt: "", present: false, invalid: false };
  const raw = String(value ?? "");
  if (raw === "0" || raw === "1" || raw === "2") return { value: raw, raw, updatedAt: updatedAt || "", present: true, invalid: false };
  return { value: "0", raw, updatedAt: updatedAt || "", present: true, invalid: true };
}

function takeQuery(budget?: QueryBudget): void {
  if (budget) consumeQuery(budget);
}

export async function readIndexState(env: Env, budget?: QueryBudget): Promise<IndexStateSnapshot> {
  takeQuery(budget);
  const row = await env.DB.prepare("SELECT value, updated_at FROM sync_state WHERE key = ?")
    .bind(DB_PRUNE_INDEX_STATE_KEY)
    .first<{ value: string; updated_at: string }>();
  return decodeIndexSnapshot(row?.value ?? null, row?.updated_at ?? null, row !== null);
}

export async function readCronState(env: Env, budget?: QueryBudget): Promise<CronStateSnapshot> {
  takeQuery(budget);
  const row = await env.DB.prepare(`SELECT
      (SELECT value FROM sync_state WHERE key = ?) AS index_value,
      (SELECT updated_at FROM sync_state WHERE key = ?) AS index_updated_at,
      (SELECT value FROM sync_state WHERE key = 'first_sync_done') AS first_sync_done`)
    .bind(DB_PRUNE_INDEX_STATE_KEY, DB_PRUNE_INDEX_STATE_KEY)
    .first<{
      index_value: string | null;
      index_updated_at: string | null;
      first_sync_done: string | null;
    }>();
  return {
    indexState: decodeIndexSnapshot(
      row?.index_value ?? null,
      row?.index_updated_at ?? null,
      row?.index_value !== null && row?.index_value !== undefined
    ),
    firstSyncDone: row?.first_sync_done !== null && row?.first_sync_done !== undefined
  };
}

export function failedIndexWindow(index: IndexStateSnapshot, now: Date = new Date()): boolean {
  if (index.invalid || index.value !== "0" || !index.updatedAt) return false;
  const updatedAt = new Date(index.updatedAt);
  if (!Number.isFinite(updatedAt.getTime())) return false;
  return utcDayString(updatedAt) === utcDayString(now) && isPruneWindow(updatedAt);
}

export function canClaimIndexBuild(index: IndexStateSnapshot, now: Date = new Date()): boolean {
  return !index.invalid && index.value === "0" && isPruneWindow(now) && !failedIndexWindow(index, now);
}

// Diagnostics only: reports whether state "2" was entered on the current UTC day.
export function isIndexDay(index: IndexStateSnapshot, now: Date = new Date()): boolean {
  if (index.value !== "2") return false;
  if (!index.updatedAt) return true;
  const updatedAt = new Date(index.updatedAt);
  if (!Number.isFinite(updatedAt.getTime())) return true;
  return utcDayString(updatedAt) === utcDayString(now);
}

export function isExpectedReadStatesIndexSql(sql: string): boolean {
  const normalized = sql.trim().replace(/\s+/g, " ");
  if (!normalized) return false;
  if (/^CREATE\s+UNIQUE\s+INDEX/i.test(normalized)) return false;
  if (/\bWHERE\b/i.test(normalized)) return false;
  return /^CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`?idx_read_states_post_id`?|"idx_read_states_post_id"|\[idx_read_states_post_id\])\s+ON\s+(?:`?read_states`?|"read_states"|\[read_states\])\s*\(\s*(?:`?post_id`?|"post_id"|\[post_id\])\s*\)\s*;?$/i.test(normalized);
}

async function readIndexInfoRows(env: Env, budget?: QueryBudget): Promise<Array<{ seqno: number; cid: number; name: string }>> {
  try {
    takeQuery(budget);
    const result = await env.DB.prepare(`PRAGMA index_info('${READ_STATES_INDEX_NAME}')`).all<{ seqno: number; cid: number; name: string }>();
    return result.results ?? [];
  } catch (pragmaError) {
    console.error("PRAGMA index_info form failed; trying table-valued pragma", truncateMessage(pragmaError));
    takeQuery(budget);
    const result = await env.DB.prepare(`SELECT seqno, cid, name FROM pragma_index_info('${READ_STATES_INDEX_NAME}')`).all<{ seqno: number; cid: number; name: string }>();
    return result.results ?? [];
  }
}

export async function verifyReadStatesIndex(env: Env, budget?: QueryBudget): Promise<IndexVerification> {
  try {
    takeQuery(budget);
    const row = await env.DB.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name = ?")
      .bind(READ_STATES_INDEX_NAME)
      .first<{ type: string; name: string; tbl_name: string; sql: string | null }>();
    if (!row) return { ok: false, reason: "index missing" };
    if (row.type !== "index" || row.name !== READ_STATES_INDEX_NAME || row.tbl_name !== "read_states") return { ok: false, reason: "index metadata mismatch" };
    if (!isExpectedReadStatesIndexSql(String(row.sql || ""))) return { ok: false, reason: "index definition mismatch" };
    const columns = await readIndexInfoRows(env, budget);
    if (columns.length !== 1 || Number(columns[0].seqno) !== 0 || columns[0].name !== "post_id") return { ok: false, reason: "index columns mismatch" };
    return { ok: true, reason: "" };
  } catch (error) {
    return { ok: false, reason: truncateMessage(error) };
  }
}

export async function claimIndexBuild(env: Env, observedUpdatedAt = "", budget?: QueryBudget): Promise<ClaimIndexBuildResult> {
  const token = nowIso();
  try {
    takeQuery(budget);
    const result = await env.DB.prepare("INSERT INTO sync_state (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at WHERE sync_state.value = '0' AND sync_state.updated_at = ?")
      .bind(DB_PRUNE_INDEX_STATE_KEY, token, observedUpdatedAt)
      .run();
    const changes = result.meta?.changes;
    if (typeof changes !== "number" || !Number.isFinite(changes)) return { status: "unknown", token: null };
    return changes === 1 ? { status: "claimed", token } : { status: "not-claimed", token: null };
  } catch (error) {
    console.error("claimIndexBuild failed; claim outcome is unknown", truncateMessage(error));
    return { status: "unknown", token: null };
  }
}

export function claimAbortsNormalWork(status: ClaimIndexBuildStatus): boolean {
  return status === "unknown";
}

async function transitionClaimedIndexState(env: Env, token: string, target: "0" | "2", budget?: QueryBudget): Promise<boolean> {
  try {
    takeQuery(budget);
    const result = await env.DB.prepare("UPDATE sync_state SET value = ?, updated_at = ? WHERE key = ? AND value = '1' AND updated_at = ?")
      .bind(target, nowIso(), DB_PRUNE_INDEX_STATE_KEY, token)
      .run();
    return Number(result.meta?.changes ?? 0) === 1;
  } catch (error) {
    console.error("read_states index state transition failed", target, truncateMessage(error));
    return false;
  }
}

export async function recordPruneError(env: Env, message: string, budget?: QueryBudget): Promise<void> {
  const value = message.length > 500 ? message.slice(0, 500) : message;
  try {
    takeQuery(budget);
    await env.DB.prepare("INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE sync_state.value IS NOT excluded.value")
      .bind(STATE_LAST_ERROR_KEY, value, nowIso())
      .run();
  } catch (error) {
    console.error("recordPruneError failed", truncateMessage(error));
  }
}

async function readIndexStateOr(env: Env, fallback: IndexStateSnapshot, budget?: QueryBudget): Promise<IndexStateSnapshot> {
  try {
    return await readIndexState(env, budget);
  } catch (error) {
    console.error("readIndexState after transition failed", truncateMessage(error));
    return fallback;
  }
}

async function settledIndexState(env: Env, budget?: QueryBudget): Promise<DbPruneIndexState> {
  const fallback: IndexStateSnapshot = { value: "1", raw: "1", updatedAt: "", present: true, invalid: false };
  return (await readIndexStateOr(env, fallback, budget)).value;
}

export async function buildAndVerifyReadStatesIndex(env: Env, token: string, budget?: QueryBudget, now: Date = new Date()): Promise<IndexBuildOutcome> {
  if (!isPruneWindow(now)) {
    const message = "index build window closed before DDL";
    console.error(message);
    const reverted = await transitionClaimedIndexState(env, token, "0", budget);
    await recordPruneError(env, message, budget);
    return { state: reverted ? "0" : await settledIndexState(env, budget), error: message };
  }
  try {
    takeQuery(budget);
    await env.DB.prepare(READ_STATES_INDEX_DDL).run();
  } catch (error) {
    const message = truncateMessage(error);
    console.error("read_states index DDL failed", message);
    const reverted = await transitionClaimedIndexState(env, token, "0", budget);
    await recordPruneError(env, message, budget);
    return { state: reverted ? "0" : await settledIndexState(env, budget), error: message };
  }
  const verification = await verifyReadStatesIndex(env, budget);
  if (!verification.ok) {
    const message = `read_states index verification failed: ${verification.reason}`;
    console.error(message);
    const reverted = await transitionClaimedIndexState(env, token, "0", budget);
    await recordPruneError(env, message, budget);
    return { state: reverted ? "0" : await settledIndexState(env, budget), error: message };
  }
  if (!(await transitionClaimedIndexState(env, token, "2", budget))) {
    const state = await settledIndexState(env, budget);
    if (state !== "2") {
      const message = "read_states index verified but state transition to 2 did not apply";
      console.error(message);
      await recordPruneError(env, message, budget);
      return { state, error: message };
    }
  }
  return { state: "2", error: "" };
}

/**
 * Recovers a state-1 row without running the DDL. A concurrent recovery may
 * promote a valid index immediately, but it must not write "0" while the
 * claiming invocation can still be alive. Both transitions are bound to the
 * observed `updated_at`; an unparseable timestamp is never evidence that the
 * holder exited, and zero changed rows always trigger a re-read.
 */
export async function recoverIndexState(env: Env, observed: IndexStateSnapshot, now: Date = new Date(), budget?: QueryBudget): Promise<IndexRecoveryResult> {
  if (observed.invalid || observed.value !== "1") return { state: observed, paused: false, error: "" };
  const verification = await verifyReadStatesIndex(env, budget);
  if (verification.ok) {
    const promoted = await transitionObservedIndexState(env, observed, "2", now, budget);
    if (promoted) return { state: { ...observed, value: "2", raw: "2", updatedAt: now.toISOString() }, paused: false, error: "" };
    const state = await readIndexStateOr(env, observed, budget);
    return { state, paused: state.value === "1", error: state.value === "1" ? "index recovery state write did not apply" : "" };
  }
  const updatedAt = new Date(observed.updatedAt);
  if (!Number.isFinite(updatedAt.getTime())) {
    return { state: observed, paused: true, error: "" };
  }
  if (now.getTime() - updatedAt.getTime() < DB_PRUNE_INDEX_HOLDER_MAX_AGE_MS) return { state: observed, paused: true, error: "" };
  const message = `read_states index recovery failed: ${verification.reason}`;
  console.error(message);
  const reverted = await transitionObservedIndexState(env, observed, "0", now, budget);
  await recordPruneError(env, message, budget);
  if (!reverted) {
    const state = await readIndexStateOr(env, observed, budget);
    return { state, paused: state.value === "1", error: state.value === "1" ? message : "" };
  }
  return { state: { ...observed, value: "0", raw: "0", updatedAt: now.toISOString() }, paused: false, error: message };
}

async function transitionObservedIndexState(env: Env, observed: IndexStateSnapshot, target: "0" | "2", now: Date, budget?: QueryBudget): Promise<boolean> {
  try {
    takeQuery(budget);
    const result = await env.DB.prepare("UPDATE sync_state SET value = ?, updated_at = ? WHERE key = ? AND value = '1' AND updated_at = ?")
      .bind(target, now.toISOString(), DB_PRUNE_INDEX_STATE_KEY, observed.updatedAt)
      .run();
    return Number(result.meta?.changes ?? 0) === 1;
  } catch (error) {
    console.error("read_states index recovery transition failed", target, truncateMessage(error));
    return false;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function truncateMessage(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  return message.length > 500 ? message.slice(0, 500) : message;
}

function errorMessageChain(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let level = 0; current !== undefined && current !== null && level <= 4 && !seen.has(current); level++) {
    seen.add(current);
    messages.push(String(current));
    if (current instanceof Error) messages.push(current.message);
    if (current instanceof Error || typeof current === "object") {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return messages;
}

export function isDailyWriteQuotaError(error: unknown): boolean {
  return errorMessageChain(error).some((raw) => {
    const message = raw.toLowerCase().replace(/\s+/g, " ").replaceAll("’", "'").trim();
    if (message.includes("exceeded d1's free tier daily row write limit")) return true;
    if (message.includes("exceeded maximum allowed rows written")) return true;
    return message.includes("rows written per day") && message.includes("exceeded");
  });
}

export async function readDatabaseSizeBytes(env: Env, budget?: QueryBudget): Promise<number | null> {
  takeQuery(budget);
  const result = await env.DB.prepare("SELECT 1").run();
  const size = result.meta?.size_after;
  return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null;
}

// A missing settings row is the documented default; a D1 query error is not a
// default. Callers decide whether to skip work, so these helpers must reject
// with the original error instead of silently choosing free-plan limits.

/**
 * Pure decode of the two capacity probe settings rows. A missing row keeps the
 * existing defaults (free plan, plan-default limit); missing paid means free.
 */
export function parsePruneSettingsRows(rows: Array<{ key: string; value: string }>): PruneSettings {
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  const paidRaw = byKey.get("d1_paid_enabled");
  const paidPlan = paidRaw === "1" || paidRaw === "true";
  return { paidPlan, limitMb: decodeStoredPruneLimitMb(byKey.get("db_prune_limit_mb"), paidPlan) };
}

export async function readPruneSettings(env: Env, budget?: QueryBudget): Promise<PruneSettings> {
  takeQuery(budget);
  const result = await env.DB.prepare("SELECT key, value FROM app_settings WHERE key IN (?, ?)")
    .bind("d1_paid_enabled", "db_prune_limit_mb")
    .all<{ key: string; value: string }>();
  return parsePruneSettingsRows(result.results ?? []);
}
