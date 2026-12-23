// Query-budget constants and the pure prefix estimator for the single reader
// sync path (inline or Queue producer). No search/FTS, notification cursor or
// capacity-deletion phases remain.
export const PREFLIGHT_QUERY_CEILING = 1;
export const INLINE_GATE_QUERY_CEILING = 1;
export const SYNC_STATE_QUERY_CEILING = 2;
// 1 gate read (fallback/direct-call path) + 1 batched settings read + 4
// retention deletes + 1 final sync_state batch. The merged-preflight path
// skips the gate read, but the ceiling keeps room for fallback paths.
export const CLEANUP_QUERY_CEILING = 7;
export const CRON_TIMING_QUERY_CEILING = 1;
// A failed sync may have completed most insert work before throwing, and its
// result carries zeroed timings, so charge a conservative failure ceiling.
export const SYNC_FAILURE_QUERY_CEILING = 30;
// Queue mode keeps insert work out of this invocation.
export const QUEUE_SYNC_QUERY_CEILING = 10;

export interface PrefixSyncResult {
  ok: boolean;
  timings?: {
    parseItemCount?: number;
    insertNewCount?: number;
    inserted?: number;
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
  return preBudget
    + SYNC_STATE_QUERY_CEILING
    + Math.ceil(feedCount / 100)
    + 1
    + (newCount > 0 ? 1 : 0)
    + CLEANUP_QUERY_CEILING
    + CRON_TIMING_QUERY_CEILING;
}
