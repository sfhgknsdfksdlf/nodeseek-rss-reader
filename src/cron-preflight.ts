// Merged cron preflight: state snapshot, capacity probe settings and size probe
// in one D1 batch. It no longer reads search/FTS or deletion/lease state.
import type { Env } from "./types";
import { DB_PRUNE_INDEX_STATE_KEY, decodeIndexSnapshot, parsePruneSettingsRows } from "./prune";
import type { IndexStateSnapshot, PruneSettings } from "./prune";

export interface CronPreflight {
  indexState: IndexStateSnapshot;
  firstSyncDone: boolean;
  firstSyncDoneValue: string | null;
  firstSyncIncomplete: string | null;
  lastCleanupAt: string | null;
  settings: PruneSettings;
  sizeBytes: number | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

// Row presence (not a value check) marks the first sync as done, matching the
// producer/bootstrap completion semantics.
function rowPresent(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function decodeSize(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseMergedPreflightRows(input: {
  stateRow: Record<string, unknown> | undefined;
  settingsRows: Array<{ key: string; value: string }>;
  sizeAfter: unknown;
}): CronPreflight {
  const row = input.stateRow;
  const indexValue = row?.index_value;
  const indexUpdatedAt = stringOrNull(row?.index_updated_at);
  return {
    indexState: decodeIndexSnapshot(
      stringOrNull(indexValue),
      indexUpdatedAt,
      rowPresent(indexValue)
    ),
    firstSyncDone: rowPresent(row?.first_sync_done),
    firstSyncDoneValue: stringOrNull(row?.first_sync_done),
    firstSyncIncomplete: stringOrNull(row?.first_sync_incomplete),
    lastCleanupAt: stringOrNull(row?.last_cleanup_at),
    settings: parsePruneSettingsRows(input.settingsRows),
    sizeBytes: decodeSize(input.sizeAfter)
  };
}

function firstRow(results: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(results) || results.length === 0) return undefined;
  const row: unknown = results[0];
  return row !== null && typeof row === "object" ? (row as Record<string, unknown>) : undefined;
}

function settingsRowsFrom(results: unknown): Array<{ key: string; value: string }> {
  if (!Array.isArray(results)) return [];
  const rows: Array<{ key: string; value: string }> = [];
  for (const entry of results) {
    if (entry === null || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.key === "string" && typeof row.value === "string") {
      rows.push({ key: row.key, value: row.value });
    }
  }
  return rows;
}

/**
 * Exactly one `env.DB.batch()`: state snapshot, capacity probe settings, and
 * the size probe. `sizeAfter` comes from the third (SELECT 1) result's
 * `meta.size_after`; no writes and no extra queries.
 */
export async function readMergedPreflight(env: Env): Promise<CronPreflight> {
  const [stateResult, settingsResult, sizeResult] = await env.DB.batch([
    env.DB.prepare(`SELECT
        (SELECT value      FROM sync_state WHERE key = ?) AS index_value,
        (SELECT updated_at FROM sync_state WHERE key = ?) AS index_updated_at,
        (SELECT value      FROM sync_state WHERE key = 'first_sync_done') AS first_sync_done,
        (SELECT value      FROM sync_state WHERE key = 'first_sync_incomplete') AS first_sync_incomplete,
        (SELECT value      FROM sync_state WHERE key = 'last_cleanup_at') AS last_cleanup_at`)
      .bind(DB_PRUNE_INDEX_STATE_KEY, DB_PRUNE_INDEX_STATE_KEY),
    env.DB.prepare("SELECT key, value FROM app_settings WHERE key IN (?, ?)")
      .bind("d1_paid_enabled", "db_prune_limit_mb"),
    env.DB.prepare("SELECT 1")
  ]);

  return parseMergedPreflightRows({
    stateRow: firstRow(stateResult.results),
    settingsRows: settingsRowsFrom(settingsResult.results),
    sizeAfter: sizeResult.meta?.size_after
  });
}
