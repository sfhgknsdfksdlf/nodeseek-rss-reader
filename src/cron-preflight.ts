// Merged cron preflight (owner-approved 2026-12-14, docs/2026-12-14-prune-window.md).
// One D1 batch replaces the previous readCronState + readPruneSettings +
// readDatabaseSizeBytes trio. Pure decoding lives in parseMergedPreflightRows so
// the semantics can be fixture-tested without D1.
import type { Env } from "./types";
import { DB_PRUNE_INDEX_STATE_KEY, decodeIndexSnapshot, parsePruneSettingsRows } from "./prune";
import type { IndexStateSnapshot, PruneSettings } from "./prune";

export interface CronPreflight {
  indexState: IndexStateSnapshot;
  pruneActive: boolean;
  blockedFull: boolean;
  ftsOrphansPending: boolean;
  searchComplete: number;
  firstSyncDone: boolean;
  firstSyncDoneValue: string | null;
  firstSyncIncomplete: string | null;
  lastCleanupAt: string | null;
  settings: PruneSettings;
  sizeBytes: number | null;
}

function indexValueOrNull(value: unknown): string | null {
  if (typeof value === "string") return value;
  return null;
}

// Mirrors readIndexStateAfterLease: row presence (not a value check) is what
// marks the first sync as done, so `first_sync_done="0"` still reads as true.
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
  const indexUpdatedAt = indexValueOrNull(row?.index_updated_at);
  return {
    indexState: decodeIndexSnapshot(
      indexValueOrNull(indexValue),
      indexUpdatedAt,
      rowPresent(indexValue)
    ),
    pruneActive: row?.active_value === "1",
    blockedFull: row?.blocked_value === "1",
    ftsOrphansPending: row?.orphans_value === "1",
    searchComplete: Number(row?.search_complete) === 1 ? 1 : 0,
    firstSyncDone: rowPresent(row?.first_sync_done),
    firstSyncDoneValue: indexValueOrNull(row?.first_sync_done),
    firstSyncIncomplete: indexValueOrNull(row?.first_sync_incomplete),
    lastCleanupAt: indexValueOrNull(row?.last_cleanup_at),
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
 * Exactly one `env.DB.batch()`: state snapshot, prune settings, and the size
 * probe. `sizeAfter` comes from the third (SELECT 1) result's `meta.size_after`;
 * no writes and no extra queries.
 */
export async function readMergedPreflight(env: Env): Promise<CronPreflight> {
  const [stateResult, settingsResult, sizeResult] = await env.DB.batch([
    env.DB.prepare(`SELECT
        (SELECT value      FROM sync_state WHERE key = ?) AS index_value,
        (SELECT updated_at FROM sync_state WHERE key = ?) AS index_updated_at,
        (SELECT value      FROM sync_state WHERE key = ?) AS active_value,
        (SELECT value      FROM sync_state WHERE key = ?) AS blocked_value,
        (SELECT value      FROM sync_state WHERE key = ?) AS orphans_value,
        (SELECT complete   FROM search_index_state WHERE id = 1) AS search_complete,
        (SELECT value      FROM sync_state WHERE key = 'first_sync_done') AS first_sync_done,
        (SELECT value      FROM sync_state WHERE key = 'first_sync_incomplete') AS first_sync_incomplete,
        (SELECT value      FROM sync_state WHERE key = 'last_cleanup_at') AS last_cleanup_at`)
      .bind(
        DB_PRUNE_INDEX_STATE_KEY,
        DB_PRUNE_INDEX_STATE_KEY,
        "db_prune_active",
        "db_prune_blocked_full",
        "db_prune_fts_orphans_pending"
      ),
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
