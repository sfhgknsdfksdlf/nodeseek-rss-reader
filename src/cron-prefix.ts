// Query-budget constants and the pure prefix estimator for the one explicit
// QueryBudget (owner-approved 2026-12-14, docs/2026-12-14-prune-window.md).
// Values are ceilings: overestimating only makes a phase wait one more minute.

export const PREFLIGHT_QUERY_CEILING = 1;
export const INLINE_GATE_QUERY_CEILING = 1;
export const SYNC_STATE_QUERY_CEILING = 2;
// syncRss stops attempting inline indexing after the first failure and emits
// exactly one record + retry-pending diagnostic pair, so this is a true bound.
export const SEARCH_INDEX_FAILURE_QUERY_CEILING = 2;
export const FIRST_SYNC_CURSOR_QUERY_CEILING = 2;
// Ceiling: 1 last_cleanup_at read + 1 batched settings read + 5 retention
// deletes + 1 final sync_state batch. The merged-preflight path skips the gate
// read, but the ceiling keeps room for the fallback and direct-call paths.
export const CLEANUP_QUERY_CEILING = 8;
export const CRON_TIMING_QUERY_CEILING = 1;
// A failed sync may have completed most insert/index work before throwing, and
// its result carries zeroed timings, so charge the full one-window ceiling.
export const SYNC_FAILURE_QUERY_CEILING = 30;
// Queue mode keeps all insert/index work out of this invocation (~9 actual).
export const QUEUE_SYNC_QUERY_CEILING = 10;

export interface PrefixSyncResult {
  ok: boolean;
  firstSync?: boolean;
  timings?: {
    parseItemCount?: number;
    insertNewCount?: number;
    inserted?: number;
    indexFailureCount?: number;
  };
}

export function estimatePrefixQueries(result: PrefixSyncResult, ingestMode: "inline" | "queue"): number {
  if (ingestMode === "queue") {
    return PREFLIGHT_QUERY_CEILING
      + QUEUE_SYNC_QUERY_CEILING
      + (result.ok ? 0 : 2)
      + CLEANUP_QUERY_CEILING
      + CRON_TIMING_QUERY_CEILING;
  }
  // The inline per-minute sync claim runs before the sync body and is one D1 call.
  const preBudget = PREFLIGHT_QUERY_CEILING + INLINE_GATE_QUERY_CEILING;
  if (!result.ok) {
    return preBudget + SYNC_FAILURE_QUERY_CEILING + CLEANUP_QUERY_CEILING + CRON_TIMING_QUERY_CEILING;
  }
  const feedCount = result.timings?.parseItemCount ?? 0;
  const newCount = result.timings?.insertNewCount ?? result.timings?.inserted ?? 0;
  const indexFailures = result.timings?.indexFailureCount ?? 0;
  return preBudget
    + SYNC_STATE_QUERY_CEILING
    + Math.ceil(feedCount / 100)
    + 1
    + (newCount > 0 ? 1 : 0)
    + (indexFailures > 0 ? SEARCH_INDEX_FAILURE_QUERY_CEILING : 0)
    + (result.firstSync ? FIRST_SYNC_CURSOR_QUERY_CEILING : 0)
    + CLEANUP_QUERY_CEILING
    + CRON_TIMING_QUERY_CEILING;
}
