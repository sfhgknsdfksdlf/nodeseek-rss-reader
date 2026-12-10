// Bounded nested-stage dictionary for the v3 experiment (factory test branch
// only; see docs/2026-12-09-abcd-v3-queue.md §4).
//
// A stage is NOT a cut: it records only whether a role reached a step and which
// step was last. Exactly three constant attributes are written per invocation:
//   nd.abcd_stage_dict   -> "v3"
//   nd.abcd_stage_last   -> the last executed stage id (empty when none)
//   nd.abcd_stage_bitmap -> fixed-length hex, one bit per dictionary id
// There are no per-post spans, no timings, and no extra D1/network/traversal.
//
// The same stage name can occur in more than one role section of the design;
// the dictionary keeps each id once (the role field disambiguates the caller).

export const ABCD_STAGE_DICT_VERSION = "v3";

// Dictionary order is the bitmap bit order (LSB-first within each nibble).
// Never reorder this array: it would change every existing bitmap. Add a new
// id at the end and bump ABCD_STAGE_DICT_VERSION instead.
export const ABCD_STAGE_IDS = [
  // B family
  "route",
  "gate_win",
  "gate_duplicate",
  "gate_fail_open",
  "state_read",
  "state_recovery",
  "settings_read",
  "size_probe",
  "cap_decision",
  "lease_acquire",
  "lease_contended",
  "postlease_snapshot",
  "snapshot_changed",
  "finally_release",
  "release_direct",
  "release_delayed",
  "release_failed",
  "quota_blocked",
  // C2 / C prefix
  "wait_first",
  "fetch_first",
  "body_decode",
  "wait_retry",
  "fetch_retry",
  "fetch_503",
  "split",
  "guid_extract",
  "fallback_full",
  "feed_dedupe",
  "existing_query",
  "existing_filter",
  "cap_select",
  "candidate_parse",
  "field_parse",
  "html_sanitize",
  "text_extract",
  "guid_mismatch",
  "invalid_candidate",
  "retained_candidate",
  // D
  "posts_prepare_bind",
  "posts_batch",
  "posts_changes",
  "fts_premark",
  "fts_input_bigram",
  "fts_sql_prepare",
  "fts_batch",
  "fts_error_record",
  "fts_retry_mark",
  "fts_restore",
  "sync_success",
  "sync_failure",
  "attempt_diagnostic",
  // notification
  "first_cursor_init",
  "notify_snapshot",
  "locked_snapshot",
  "no_sub_or_caught_up",
  "posts_subs_read",
  "settings",
  "compile",
  "match",
  "pushlog_dedupe",
  "channel_send",
  "pushlog_write",
  "cursor_commit",
  "lease_release",
  "budget_skip",
  "external_failure",
  // sync foreground
  "prefix_budget",
  "refresh_before_claim",
  "state_reread",
  "claim",
  "ddl",
  "verify",
  "state_commit",
  "cleanup_gate",
  "cleanup_settings",
  "cleanup_read_states",
  "cleanup_push_logs",
  "cleanup_rss_attempts",
  "cleanup_user_sessions",
  "cleanup_admin_sessions",
  "cleanup_stamp",
  "timing_decision",
  "timing_sampled",
  "timing_forced",
  "timing_not_written",
  // capacity / background
  "prune_admit",
  "refresh_before_prune",
  "index_size_check",
  "candidate_page",
  "reserve",
  "delete_batch",
  "full_db_fallback",
  "refund",
  "cursor_state",
  "bg_plan",
  "orphan_tri",
  "orphan_bi",
  "orphan_cursor",
  "backfill_page",
  "backfill_index_cursor",
  "error_record",
  // queue producer
  "shared_state",
  "shared_lease",
  "fetch",
  "cheap_guid",
  "unique_feed",
  "first_state",
  "probe_existing",
  "snapshot_write_or_repair",
  "bootstrap_or_normal_select",
  "released_filter",
  "cap",
  "pack_utf8",
  "oversize",
  "send_groups",
  "send_batch",
  "bootstrap_diagnostic",
  "sync_status",
  // queue consumer (parse_sanitize_text shares no id with an earlier section)
  "validate",
  "parse_sanitize_text",
  "required_fields",
  "posts_bind",
  "changes",
  "guid_reread",
  "map_unique_ids",
  "fts_build",
  "retry_mark",
  "ack_or_retry",
  // maintenance (its own bounded ids; appended so earlier bit positions never shift)
  "maintenance_eligibility",
  "backfill_empty_complete",
  "backfill_nonempty"
] as const;

export type AbcdStageId = (typeof ABCD_STAGE_IDS)[number];

const STAGE_INDEX = new Map<string, number>(ABCD_STAGE_IDS.map((id, index) => [id, index]));
export const ABCD_STAGE_BITMAP_LENGTH = Math.ceil(ABCD_STAGE_IDS.length / 4);

export type AbcdStageFn = (id: AbcdStageId) => void;

export interface AbcdStageAttributeSpan {
  readonly isTraced: boolean;
  setAttribute(key: string, value: string): void;
}

interface AbcdStageRecorderState {
  readonly executed: Set<number>;
  last: AbcdStageId | null;
}

export interface AbcdStageRecorder extends AbcdStageRecorderState {
  mark(id: AbcdStageId): void;
  flush(): void;
}

// Pure encoder shared by the recorder and fixtures. Bit `index % 4` of nibble
// `floor(index / 4)`, rendered as one hex character per nibble.
export function encodeAbcdStageBitmap(executed: ReadonlySet<number>): string {
  const nibbles = new Array<number>(ABCD_STAGE_BITMAP_LENGTH).fill(0);
  for (const index of executed) {
    if (!Number.isInteger(index) || index < 0 || index >= ABCD_STAGE_IDS.length) continue;
    nibbles[Math.floor(index / 4)] |= 1 << (index % 4);
  }
  return nibbles.map((nibble) => nibble.toString(16)).join("");
}

// JSON-friendly fixture helper: ignores unknown ids so a malformed caller can
// never set an out-of-dictionary bit.
export function abcdStageBitmapFor(ids: readonly string[]): string {
  const executed = new Set<number>();
  for (const id of ids) {
    const index = STAGE_INDEX.get(id);
    if (index !== undefined) executed.add(index);
  }
  return encodeAbcdStageBitmap(executed);
}

export function abcdStageDictionaryInfo(): { version: string; count: number; bitmapLength: number } {
  return { version: ABCD_STAGE_DICT_VERSION, count: ABCD_STAGE_IDS.length, bitmapLength: ABCD_STAGE_BITMAP_LENGTH };
}

// Returns undefined when the invocation is not traced, so callers stay on the
// pure zero-overhead path (off / v1 / v2 / untraced).
export function createAbcdStageRecorder(span: AbcdStageAttributeSpan | undefined): AbcdStageRecorder | undefined {
  if (!span || !span.isTraced) return undefined;
  return {
    executed: new Set<number>(),
    last: null,
    mark(id: AbcdStageId): void {
      const index = STAGE_INDEX.get(id);
      if (index === undefined) return;
      this.executed.add(index);
      this.last = id;
    },
    flush(): void {
      span.setAttribute("nd.abcd_stage_dict", ABCD_STAGE_DICT_VERSION);
      span.setAttribute("nd.abcd_stage_last", this.last ?? "");
      span.setAttribute("nd.abcd_stage_bitmap", encodeAbcdStageBitmap(this.executed));
    }
  };
}
