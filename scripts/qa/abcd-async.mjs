#!/usr/bin/env node
// Parent async harness for the C2 / D-no-FTS (inline-v2) experiment.
//
// Stage 1 only: infrastructure, P0 smoke, and the gate/annotation matrix.
// Stage 2 (C2/C, D/D_no_fts, v1 baseline replay, repair drill) plugs into the
// STAGES map below without changing this file's lifecycle/cleanup machinery.
//
// Dispatch is ONLY via `worker.fetch("http://<worker-name>/__scheduled?cron=...")`
// with `dev.testScheduled: true`. `worker.scheduled()` is broken in Wrangler
// 4.85 and must never be used here. There is no detached `wrangler dev`.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const migrationsDir = path.join(repoRoot, "migrations");
const workerEntry = path.join(here, "abcd-worker.ts");

const RUN_STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const RUN_TOKEN = randomUUID();
const SUMMARY_PATH = path.join(os.tmpdir(), `abcd-qa-evidence-${RUN_STAMP}.json`);
const WORKER_NAME = "abcd-qa";
const D1_DATABASE_NAME = "nodeseek-rss-reader";
const D1_DATABASE_ID = "local-abcd-qa";

const SYNC_CRON = "*/1 * * * *";
const NOTIFY_CRON = "* * * * *";
const MAINTENANCE_CRON = "0-59 * * * *";
const DEFAULT_STAGE = "full";

const START_TIMEOUT_MS = 60000;
const MIGRATION_TIMEOUT_MS = 60000;
const ROUND_TIMEOUT_MS = 90000;
const CONTROL_TIMEOUT_MS = 15000;
const HEALTH_TIMEOUT_MS = 15000;
const CLEANUP_TIMEOUT_MS = 10000;

const scenarios = [];
const groups = [];
const groupCache = new Map();
const groupVars = new Map();
let fixtureServer = null;
let fixtureOrigin = null;
let cleanupPromise = null;
let cleaned = false;
let cliRunCount = 0;

const fixture = {
  waiters: new Map(),
  receipts: new Map(),
  rssAttempts: new Map(),
  rssLog: [],
  duplicates: [],
  expectedDuplicateRounds: new Set(),
  currentRoundId: null,
  currentMode: "ok"
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function blockedError(message) {
  const error = new Error(message);
  error.blocked = true;
  return error;
}

function sanitize(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
}

function truncate(value, max = 800) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function settle(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function attrMap(receipt) {
  const map = {};
  for (const entry of receipt?.spanAttributes ?? []) map[entry.key] = entry.value;
  return map;
}

const STAGE_ATTR_KEYS = ["nd.abcd_stage_dict", "nd.abcd_stage_last", "nd.abcd_stage_bitmap"];
const stageDictCache = new Map();

function stageIds(ids) {
  return [...ids];
}

const V3_INLINE_CUTS = [
  "A",
  "B_state_prelease",
  "B_lease_acquire",
  "B",
  "C2_fetch_decode",
  "C2_split",
  "C2_guid_extract",
  "C2_feed_dedupe",
  "C2_existing_query",
  "C2",
  "C",
  "D"
];

// Windowed-prune flow (docs/2026-12-14-prune-window.md): the merged preflight
// replaces the separate state/settings/size reads, and no lease exists outside
// the UTC 23:30-00:00 state-2 prune branch. B cuts are now pure prefix returns.
const V3_PRE_FLOW = stageIds(["route", "gate_win", "state_read", "cap_decision"]);
const V3_FETCH = stageIds([...V3_PRE_FLOW, "wait_first", "fetch_first", "body_decode"]);
const V3_AFTER_SPLIT = stageIds([...V3_FETCH, "split"]);
const V3_AFTER_GUID = stageIds([...V3_AFTER_SPLIT, "guid_extract"]);
const V3_AFTER_FEED = stageIds([...V3_AFTER_GUID, "feed_dedupe"]);
const V3_AFTER_EXISTING = stageIds([...V3_AFTER_FEED, "existing_query"]);
const V3_AFTER_CAP = stageIds([...V3_AFTER_EXISTING, "existing_filter", "cap_select"]);
const V3_AFTER_PARSE = stageIds([
  ...V3_AFTER_CAP,
  "candidate_parse",
  "field_parse",
  "html_sanitize",
  "text_extract",
  "retained_candidate"
]);
const V3_D_FOREGROUND = stageIds([
  ...V3_AFTER_PARSE,
  "posts_prepare_bind",
  "fts_premark",
  "posts_batch",
  "posts_changes",
  "fts_input_bigram",
  "fts_sql_prepare",
  "fts_batch",
  "fts_restore",
  "sync_success"
]);
const V3_D_TAIL = stageIds([
  "prefix_budget",
  "notify_snapshot",
  "first_cursor_init",
  "cursor_commit",
  "cleanup_gate",
  "timing_decision",
  "timing_sampled",
  "prune_admit",
  "bg_plan"
]);
const V3_D_IDS = stageIds([...V3_D_FOREGROUND, ...V3_D_TAIL]);
const V3_LEASE_TAIL = stageIds(["lease_acquire", "index_size_check", "finally_release"]);

const V3_CUT_STAGES = {
  A: { ids: stageIds(["route", "gate_win"]), last: "gate_win" },
  B_state_prelease: { ids: V3_PRE_FLOW, last: "cap_decision" },
  B_lease_acquire: { ids: V3_PRE_FLOW, last: "cap_decision" },
  B: { ids: V3_PRE_FLOW, last: "cap_decision" },
  C2_fetch_decode: { ids: V3_FETCH, last: "body_decode" },
  C2_split: { ids: V3_AFTER_SPLIT, last: "split" },
  C2_guid_extract: { ids: V3_AFTER_GUID, last: "guid_extract" },
  C2_feed_dedupe: { ids: V3_AFTER_FEED, last: "feed_dedupe" },
  C2_existing_query: { ids: V3_AFTER_EXISTING, last: "existing_query" },
  C2: { ids: V3_AFTER_CAP, last: "cap_select" },
  C: { ids: V3_AFTER_PARSE, last: "retained_candidate" },
  D: { ids: V3_D_IDS, last: "bg_plan" }
};

const V3_QUEUE_PRODUCER_STAGES = {
  ids: stageIds([
    "fetch",
    "split",
    "cheap_guid",
    "unique_feed",
    "first_state",
    "probe_existing",
    "pack_utf8",
    "bootstrap_or_normal_select",
    "released_filter",
    "cap",
    "send_groups",
    "send_batch",
    "sync_status"
  ]),
  last: "sync_status"
};

const V3_QUEUE_CONSUMER_STAGES = {
  ids: stageIds([
    "validate",
    "parse_sanitize_text",
    "required_fields",
    "posts_bind",
    "posts_batch",
    "changes",
    "guid_reread",
    "map_unique_ids",
    "fts_build",
    "fts_sql_prepare",
    "fts_input_bigram",
    "fts_batch",
    "ack_or_retry"
  ]),
  last: "ack_or_retry"
};

const V3_QUEUE_NOTIFY_STAGES = {
  ids: stageIds([
    "notify_snapshot",
    "lease_acquire",
    "locked_snapshot",
    "first_cursor_init",
    "cursor_commit",
    "lease_release"
  ]),
  last: "lease_release"
};

const V3_MAINTENANCE_BACKFILL_STAGES = {
  ids: stageIds(["maintenance_eligibility", "backfill_page", "backfill_empty_complete"]),
  last: "backfill_empty_complete"
};

const V3_CLEANUP_STAGES = {
  ids: stageIds([
    ...V3_D_IDS,
    "cleanup_settings",
    "cleanup_rss_attempts",
    "cleanup_read_states",
    "cleanup_push_logs",
    "cleanup_admin_sessions",
    "cleanup_user_sessions",
    "cleanup_stamp"
  ]),
  last: "bg_plan"
};

// A real queue-mode sync round through runScheduled: the merged preflight, then
// the producer, then cleanup/timing/prune admission. No lease outside the
// window, so the run ends at bg_plan.
const V3_QUEUE_SYNC_STAGES = {
  ids: stageIds([
    "state_read",
    "shared_state",
    "cap_decision",
    "fetch",
    "split",
    "cheap_guid",
    "unique_feed",
    "first_state",
    "probe_existing",
    "pack_utf8",
    "bootstrap_or_normal_select",
    "released_filter",
    "cap",
    "send_groups",
    "send_batch",
    "sync_status",
    "prefix_budget",
    "cleanup_gate",
    "timing_decision",
    "timing_sampled",
    "prune_admit",
    "bg_plan"
  ]),
  last: "bg_plan"
};

// First-sync (empty snapshot) and repair (invalid window start) both persist a
// snapshot before selecting bootstrap targets.
const V3_QUEUE_PRODUCER_FIRST_SYNC_STAGES = {
  // A first-sync snapshot that is neither complete nor expired takes the
  // bootstrap path directly: no released-GUID filter runs in that branch.
  ids: stageIds([
    ...V3_QUEUE_PRODUCER_STAGES.ids.filter((id) => id !== "released_filter"),
    "snapshot_write_or_repair"
  ]),
  last: "sync_status"
};

// Direct partial-send probe: only send_batch is attempted; the first group is
// preserved and the second group fails.
const V3_QUEUE_SEND_PARTIAL_STAGES = {
  ids: stageIds(["send_batch"]),
  last: "send_batch"
};

// A single oversize item is recorded and never transported, so no send stages.
const V3_QUEUE_PRODUCER_OVERSIZE_STAGES = {
  ids: stageIds([
    "fetch",
    "split",
    "cheap_guid",
    "unique_feed",
    "first_state",
    "probe_existing",
    "pack_utf8",
    "bootstrap_or_normal_select",
    "released_filter",
    "cap",
    "oversize",
    "sync_status"
  ]),
  last: "sync_status"
};

// The consumer marks fts_batch once an index attempt starts, then records the
// error and the complete=0 retry flag before ACKing the repair mark.
const V3_QUEUE_CONSUMER_FTS_FAIL_STAGES = {
  ids: stageIds([
    "validate",
    "parse_sanitize_text",
    "required_fields",
    "posts_bind",
    "posts_batch",
    "changes",
    "guid_reread",
    "map_unique_ids",
    "fts_build",
    "fts_sql_prepare",
    "fts_input_bigram",
    "fts_batch",
    "error_record",
    "retry_mark",
    "ack_or_retry"
  ]),
  last: "ack_or_retry"
};

// First FTS prepare failure: fts_sql_prepare was attempted, but the bigram
// input and batch must not be marked.
const V3_QUEUE_CONSUMER_FTS_PREPARE_FAIL_STAGES = {
  ids: stageIds([
    "validate",
    "parse_sanitize_text",
    "required_fields",
    "posts_bind",
    "posts_batch",
    "changes",
    "guid_reread",
    "map_unique_ids",
    "fts_build",
    "fts_sql_prepare",
    "error_record",
    "retry_mark",
    "ack_or_retry"
  ]),
  last: "ack_or_retry"
};

// Missing title/link: required_fields is checked, then the item is skipped
// before any posts/FTS work, so fts_batch is absent.
const V3_QUEUE_CONSUMER_MISSING_STAGES = {
  ids: stageIds(["validate", "parse_sanitize_text", "required_fields", "ack_or_retry"]),
  last: "ack_or_retry"
};

// Empty items fail the envelope validator before field parsing.
const V3_QUEUE_CONSUMER_INVALID_STAGES = {
  ids: stageIds(["validate", "ack_or_retry"]),
  last: "ack_or_retry"
};

// A subscribed new post with both channels enabled but no provider configured:
// both sends are skipped (no external request, no channel_send), push logs are
// written, and the cursor advances past the post.
const V3_QUEUE_NOTIFY_SUBSCRIBED_STAGES = {
  ids: stageIds([
    "notify_snapshot",
    "lease_acquire",
    "locked_snapshot",
    "posts_subs_read",
    "pushlog_dedupe",
    "settings",
    "compile",
    "match",
    "pushlog_write",
    "cursor_commit",
    "lease_release"
  ]),
  last: "lease_release"
};

// Disabled channels stop after matching, so the 500-match unit boundary runs
// without any channel send or push-log write.
const V3_QUEUE_NOTIFY_MATCH_STAGES = {
  ids: stageIds([
    "notify_snapshot",
    "lease_acquire",
    "locked_snapshot",
    "posts_subs_read",
    "pushlog_dedupe",
    "compile",
    "match",
    "cursor_commit",
    "lease_release"
  ]),
  last: "lease_release"
};

// A configured Brevo endpoint returns 503 locally: channel_send and
// external_failure are both recorded, the failed push log is written, and the
// cursor remains on the failed channel.
const V3_QUEUE_NOTIFY_PROVIDER_FAIL_STAGES = {
  ids: stageIds([
    "notify_snapshot",
    "lease_acquire",
    "locked_snapshot",
    "posts_subs_read",
    "pushlog_dedupe",
    "settings",
    "compile",
    "match",
    "channel_send",
    "external_failure",
    "pushlog_write",
    "cursor_commit",
    "lease_release"
  ]),
  last: "lease_release"
};

// The push-log write itself fails after the provider 503. external_failure must
// already be marked; no cursor_commit is allowed.
const V3_QUEUE_NOTIFY_PUSHLOG_FAIL_STAGES = {
  ids: stageIds([
    "notify_snapshot",
    "lease_acquire",
    "locked_snapshot",
    "posts_subs_read",
    "pushlog_dedupe",
    "settings",
    "compile",
    "match",
    "channel_send",
    "external_failure",
    "pushlog_write",
    "lease_release"
  ]),
  last: "lease_release"
};

const V3_MAINTENANCE_NONEMPTY_STAGES = {
  ids: stageIds(["maintenance_eligibility", "backfill_page", "backfill_nonempty", "backfill_index_cursor"]),
  last: "backfill_index_cursor"
};

const V3_PRUNE_DELETE_STAGES = {
  ids: stageIds(["index_size_check", "candidate_page", "reserve", "delete_batch", "cursor_state"]),
  last: "cursor_state"
};

// A failed raw-batch release leaves the lease in place; the threshold-sized
// fixture lets the prune path reach its candidate step before the invocation
// finishes its (suppressed) background planning and ends.
const V3_D_RELEASE_FAILED_STAGES = {
  ids: stageIds([...V3_D_IDS, ...V3_LEASE_TAIL, "candidate_page", "cursor_state"]),
  last: "bg_plan"
};

// Release now happens BEFORE the background chain, so the lease is gone while
// backfill still runs. Asserted as a contains-set because the notification
// stages depend on the cursor left by earlier scenarios.
const V3_RELEASE_BEFORE_BG_REQUIRED = stageIds([
  "prune_admit",
  "lease_acquire",
  "index_size_check",
  "finally_release",
  "bg_plan",
  "backfill_page",
  "backfill_nonempty",
  "backfill_index_cursor"
]);
const V3_RELEASE_BEFORE_BG_FORBIDDEN = stageIds([
  "release_direct",
  "release_delayed",
  "release_failed",
  "postlease_snapshot",
  "refresh_before_claim",
  "refresh_before_prune",
  "shared_lease"
]);

async function stageDictionary(group) {
  const cached = stageDictCache.get(group.label);
  if (cached) return cached;
  const result = await control(group, "/__qa/stage-dict");
  expect(result.status === 200, `stage-dict failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  expect(result.body && Array.isArray(result.body.ids), `stage-dict payload malformed: ${truncate(result.text)}`);
  expect(result.body.version === "v3", `stage-dict version ${result.body.version} != v3`);
  stageDictCache.set(group.label, result.body);
  return result.body;
}

function stageBitmap(ids, dictionary) {
  const nibbles = new Array(dictionary.bitmapLength).fill(0);
  for (const id of ids) {
    const index = dictionary.ids.indexOf(id);
    expect(index >= 0, `unknown stage id ${id} for dictionary ${dictionary.version}`);
    nibbles[Math.floor(index / 4)] |= 1 << (index % 4);
  }
  return nibbles.map((nibble) => nibble.toString(16)).join("");
}

async function assertStageAttrsFrom(group, label, spanAttributes, expected) {
  const dictionary = await stageDictionary(group);
  const attrs = attrMap({ spanAttributes });
  const present = STAGE_ATTR_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(attrs, key));
  expect(present.length === STAGE_ATTR_KEYS.length, `${label} missing stage attrs: ${JSON.stringify(present)}`);
  expect(attrs["nd.abcd_stage_dict"] === dictionary.version, `${label} stage dict ${attrs["nd.abcd_stage_dict"]} != ${dictionary.version}`);
  expect(attrs["nd.abcd_stage_last"] === expected.last, `${label} stage last ${attrs["nd.abcd_stage_last"]} != ${expected.last}`);
  const actual = attrs["nd.abcd_stage_bitmap"];
  expect(typeof actual === "string" && actual.length === dictionary.bitmapLength, `${label} stage bitmap length ${actual && actual.length} != ${dictionary.bitmapLength}`);
  const hasBit = (id) => {
    const index = dictionary.ids.indexOf(id);
    return index >= 0 && (Number.parseInt(actual[Math.floor(index / 4)], 16) & (1 << (index % 4))) !== 0;
  };
  const wanted = stageBitmap(expected.ids, dictionary);
  if (actual !== wanted) {
    const missing = expected.ids.filter((id) => !hasBit(id));
    const extras = dictionary.ids.filter((id) => hasBit(id) && !expected.ids.includes(id));
    throw new Error(`${label} stage bitmap ${actual} != ${wanted} (last=${expected.last}, missing=${JSON.stringify(missing)}, extra=${JSON.stringify(extras)})`);
  }
  return { dictionary, bitmap: actual, last: expected.last };
}

async function assertStageAttrs(group, round, expected) {
  return assertStageAttrsFrom(group, round.roundId, round.receipt.spanAttributes, expected);
}

async function assertStageContainsFrom(group, label, spanAttributes, required, forbidden = []) {
  const dictionary = await stageDictionary(group);
  const attrs = attrMap({ spanAttributes });
  const present = STAGE_ATTR_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(attrs, key));
  expect(present.length === STAGE_ATTR_KEYS.length, `${label} missing stage attrs: ${JSON.stringify(present)}`);
  expect(attrs["nd.abcd_stage_dict"] === dictionary.version, `${label} stage dict ${attrs["nd.abcd_stage_dict"]} != ${dictionary.version}`);
  const actual = attrs["nd.abcd_stage_bitmap"];
  expect(typeof actual === "string" && actual.length === dictionary.bitmapLength, `${label} stage bitmap length ${actual && actual.length} != ${dictionary.bitmapLength}`);
  const hasBit = (id) => {
    const index = dictionary.ids.indexOf(id);
    return index >= 0 && (Number.parseInt(actual[Math.floor(index / 4)], 16) & (1 << (index % 4))) !== 0;
  };
  const missing = required.filter((id) => !hasBit(id));
  const unexpected = forbidden.filter((id) => hasBit(id));
  expect(missing.length === 0, `${label} stage bitmap missing ${JSON.stringify(missing)} (last=${attrs["nd.abcd_stage_last"]})`);
  expect(unexpected.length === 0, `${label} stage bitmap unexpectedly has ${JSON.stringify(unexpected)} (last=${attrs["nd.abcd_stage_last"]})`);
  return { bitmap: actual, last: attrs["nd.abcd_stage_last"] };
}

function assertNoStageAttrs(round) {
  const attrs = attrMap(round.receipt);
  const present = STAGE_ATTR_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(attrs, key));
  expect(present.length === 0, `${round.roundId} unexpected stage attrs: ${JSON.stringify(present)}`);
}

// The suite must not overlap the UTC 23:30–00:00 capacity-prune window.
function assertNotPruneWindow() {
  const now = new Date();
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (minutes >= 23 * 60 + 30) {
    throw blockedError("BLOCKED: the suite overlaps the UTC 23:30–00:00 prune window; rerun after 00:00 UTC");
  }
}

// ---------------------------------------------------------------------------
// Fixture server: deterministic RSS + receipt ACK
// ---------------------------------------------------------------------------

function feedItem(guid, roundId, index = 0) {
  const safeGuid = String(guid).replace(/[<>&"]/g, "");
  return (
    `<item><guid isPermaLink="false">${safeGuid}</guid><title>QA ${roundId} ${index}</title>` +
    `<link>https://example.com/${encodeURIComponent(safeGuid)}</link>` +
    `<description>body ${roundId} ${index}</description>` +
    `<pubDate>Wed, 04 Dec 2024 00:00:00 GMT</pubDate><author>qa</author></item>`
  );
}

function repairItem(guid, title, body) {
  const safeGuid = String(guid).replace(/[<>&"]/g, "");
  return (
    `<item><guid isPermaLink="false">${safeGuid}</guid><title>${title}</title>` +
    `<link>https://example.com/${encodeURIComponent(safeGuid)}</link>` +
    `<description>${body}</description>` +
    `<pubDate>Wed, 04 Dec 2024 00:00:00 GMT</pubDate><author>qa</author></item>`
  );
}

// One item whose chunk exceeds INGEST_HARD_BYTES (120KiB): the producer must
// record it as oversize and never transport it.
function oversizeFeedItem(roundId) {
  const guid = `qa-${roundId}-oversize`;
  const safeGuid = guid.replace(/[<>&"]/g, "");
  return (
    `<item><guid isPermaLink="false">${safeGuid}</guid><title>QA ${roundId} oversize</title>` +
    `<link>https://example.com/${encodeURIComponent(safeGuid)}</link>` +
    `<description>${"x".repeat(130000)}</description>` +
    `<pubDate>Wed, 04 Dec 2024 00:00:00 GMT</pubDate><author>qa</author></item>`
  );
}

function repairFeedItems(includeI1) {
  const u1 = `repair-u1-${RUN_STAMP}`;
  const u2 = `repair-u2-${RUN_STAMP}`;
  const i1 = `repair-i1-${RUN_STAMP}`;
  const items =
    repairItem(u1, `蓝砂 石墨桥 U1 ${RUN_STAMP}`, "蓝砂 石墨桥") +
    repairItem(u2, `石墨桥 蓝砂 U2 ${RUN_STAMP}`, "石墨桥 蓝砂");
  return includeI1 ? items + repairItem(i1, `普通帖子 I1 ${RUN_STAMP}`, "普通内容") : items;
}

function feedXml(roundId, mode) {
  // No guid, no link, no title: forces the cheap-GUID fallback path.
  const invalid = `<item><description>invalid item without guid link or title</description></item>`;
  let items;
  if (mode.startsWith("fixed:")) {
    items = feedItem(mode.slice("fixed:".length), roundId, 0);
  } else if (mode === "duplicate") {
    items = feedItem(`qa-${roundId}`, roundId, 0) + feedItem(`qa-${roundId}`, roundId, 1);
  } else if (mode === "two-new") {
    items = feedItem(`qa-${roundId}-1`, roundId, 1) + feedItem(`qa-${roundId}-2`, roundId, 2);
  } else if (mode === "fallback") {
    items = invalid + feedItem(`qa-${roundId}`, roundId, 0);
  } else if (mode === "oversize") {
    items = oversizeFeedItem(roundId);
  } else if (mode.startsWith("multi:")) {
    const count = Number(mode.slice("multi:".length));
    if (!Number.isSafeInteger(count) || count < 1 || count > 20) throw new Error(`invalid multi feed count: ${mode}`);
    items = Array.from({ length: count }, (_value, index) => feedItem(`qa-${roundId}-${index}`, roundId, index)).join("");
  } else if (mode === "repair-gap") {
    items = repairFeedItems(false);
  } else if (mode === "repair-r2") {
    items = repairFeedItems(true);
  } else {
    items = feedItem(`qa-${roundId}`, roundId, 0);
  }
  return (
    `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>` +
    `<title>QA ${roundId}</title><link>https://example.com/</link>` +
    `<description>QA feed</description>${items}</channel></rss>`
  );
}

async function startFixture() {
  fixtureServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/rss") {
      const roundId = fixture.currentRoundId ?? "unconfigured";
      const mode = fixture.currentMode;
      const attempts = fixture.rssAttempts.get(roundId) ?? 0;
      fixture.rssAttempts.set(roundId, attempts + 1);
      let status = 200;
      if (mode === "503-always" || (mode === "503-then-200" && attempts === 0)) {
        status = 503;
      }
      fixture.rssLog.push({ roundId, mode, attempt: attempts + 1, status, at: Date.now() });
      let body = feedXml(roundId, mode);
      let contentType = "application/rss+xml; charset=utf-8";
      if (status === 503) {
        body = "fixture 503";
        contentType = "text/plain; charset=utf-8";
      }
      res.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
      res.end(body);
      return;
    }
    if (url.pathname === "/receipt" && req.method === "POST") {
      if (url.searchParams.get("token") !== RUN_TOKEN) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("forbidden");
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      const roundId = parsed && typeof parsed.roundId === "string" ? parsed.roundId : null;
      if (!parsed || !roundId) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("bad receipt");
        return;
      }
      if (fixture.receipts.has(roundId)) {
        fixture.duplicates.push(roundId);
        res.writeHead(409, { "content-type": "text/plain" });
        res.end("duplicate receipt");
        return;
      }
      const waiter = fixture.waiters.get(roundId);
      if (!waiter) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("bad receipt");
        return;
      }
      fixture.receipts.set(roundId, parsed);
      fixture.waiters.delete(roundId);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ack");
      // ACK is sent before the waiter resolves; the worker only returns after
      // it has read this response, so ACK always precedes dispatch resolution.
      const ackAt = Date.now();
      waiter.resolve({ receipt: parsed, ackAt });
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve, reject) => {
    const server = fixtureServer;
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = fixtureServer.address();
  fixtureOrigin = `http://127.0.0.1:${address.port}`;
}

async function closeFixture() {
  if (!fixtureServer) return true;
  const server = fixtureServer;
  fixtureServer = null;
  const closed = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), CLEANUP_TIMEOUT_MS);
    server.close(() => {
      clearTimeout(timer);
      resolve(true);
    });
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  });
  return closed;
}

function registerReceiptWaiter(roundId) {
  if (fixture.waiters.has(roundId)) throw new Error(`receipt waiter already registered: ${roundId}`);
  return new Promise((resolve) => {
    fixture.waiters.set(roundId, { resolve });
  });
}

function discardReceiptWaiter(roundId) {
  fixture.waiters.delete(roundId);
}

function setFixtureRound(roundId, mode) {
  fixture.currentRoundId = roundId;
  fixture.currentMode = mode;
  fixture.rssAttempts.set(roundId, 0);
}

function rssRequestsFor(roundId) {
  return fixture.rssLog.filter((entry) => entry.roundId === roundId);
}

// ---------------------------------------------------------------------------
// Wrangler CLI: per-file migrations + schema verification
// ---------------------------------------------------------------------------

function runWrangler(args, timeoutMs) {
  cliRunCount += 1;
  return spawnSync("npx", args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    shell: process.platform === "win32",
    env: {
      ...process.env,
      CI: "1",
      WRANGLER_SEND_METRICS: "false",
      NO_COLOR: "1"
    }
  });
}

function d1Execute(persistDir, configPath, sql, json = false) {
  const args = [
    "--no-install",
    "wrangler",
    "d1",
    "execute",
    D1_DATABASE_NAME,
    "--local",
    "--persist-to",
    persistDir,
    "--config",
    configPath
  ];
  if (json) args.push("--json");
  args.push("--command", sql.startsWith(" ") ? sql : ` ${sql}`);
  const result = runWrangler(args, MIGRATION_TIMEOUT_MS);
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw blockedError(`wrangler d1 execute timed out after ${MIGRATION_TIMEOUT_MS}ms`);
    }
    throw blockedError(`wrangler d1 execute failed: ${result.error.message}`);
  }
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function parseWranglerRows(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`wrangler --json output was not JSON: ${truncate(stdout)} (${messageOf(error)})`);
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return Array.isArray(entry?.results) ? entry.results : [];
}

function applyMigrations(group) {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const started = Date.now();
    const result = d1Execute(group.persist, group.configPath, ` ${sql}`);
    group.cliRuns.push({ step: `migration:${file}`, status: result.status, ms: Date.now() - started });
    if (result.status !== 0) {
      throw blockedError(`migration ${file} failed: ${truncate(result.stderr || result.stdout)}`);
    }
  }
  group.migrations = files;
}

function verifyCoreSchema(group) {
  const expected = [
    "posts",
    "users",
    "sync_state",
    "search_index_state",
    "posts_search_trigram",
    "posts_search_bigrams"
  ];
  const sql =
    "SELECT name FROM sqlite_schema WHERE name IN " +
    "('posts','users','sync_state','search_index_state','posts_search_trigram','posts_search_bigrams') ORDER BY name";
  const started = Date.now();
  const result = d1Execute(group.persist, group.configPath, sql, true);
  group.cliRuns.push({ step: "schema:core", status: result.status, ms: Date.now() - started });
  if (result.status !== 0) throw blockedError(`core schema query failed: ${truncate(result.stderr || result.stdout)}`);
  const names = new Set(parseWranglerRows(result.stdout).map((row) => row.name));
  const missing = expected.filter((name) => !names.has(name));
  if (missing.length) throw blockedError(`schema missing after migrations: ${missing.join(", ")}`);
  return [...names];
}

function verifyFinalSchema(group) {
  const expected = [
    "posts",
    "users",
    "sync_state",
    "search_index_state",
    "posts_search_trigram",
    "posts_search_bigrams",
    "idx_read_states_post_id"
  ];
  const sql =
    "SELECT name FROM sqlite_schema WHERE name IN " +
    "('posts','users','sync_state','search_index_state','posts_search_trigram','posts_search_bigrams','idx_read_states_post_id') ORDER BY name";
  const started = Date.now();
  const result = d1Execute(group.persist, group.configPath, sql, true);
  group.cliRuns.push({ step: "schema:final", status: result.status, ms: Date.now() - started });
  if (result.status !== 0) throw new Error(`final schema query failed: ${truncate(result.stderr || result.stdout)}`);
  const names = new Set(parseWranglerRows(result.stdout).map((row) => row.name));
  const missing = expected.filter((name) => !names.has(name));
  return { ok: missing.length === 0, names: [...names], missing };
}

// ---------------------------------------------------------------------------
// Worker groups
// ---------------------------------------------------------------------------

function groupConfig(vars) {
  return {
    name: WORKER_NAME,
    main: workerEntry,
    compatibility_date: "2026-04-24",
    vars: {
      RSS_URL: `${fixtureOrigin}/rss`,
      QA_FIXTURE_ORIGIN: fixtureOrigin,
      QA_RUN_TOKEN: RUN_TOKEN,
      COMMIT_VERSION: "local",
      INGEST_MODE: "inline",
      INGEST_ITEMS_PER_MESSAGE: "5",
      ABCD_EXPERIMENT: "0",
      ...vars
    },
    d1_databases: [
      {
        binding: "DB",
        database_name: D1_DATABASE_NAME,
        database_id: D1_DATABASE_ID
      }
    ]
  };
}

async function startGroup(label, vars) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `abcd-qa-${label}-${RUN_STAMP}-`));
  const group = {
    label,
    root,
    persist: path.join(root, "persist"),
    configPath: path.join(root, "wrangler.qa.jsonc"),
    migrationConfigPath: path.join(root, "wrangler.migrate.jsonc"),
    evidenceDir: path.join(root, "evidence"),
    worker: null,
    workerUrl: null,
    cliRuns: [],
    migrations: [],
    disposed: false,
    portClosed: null,
    schemaCheck: null,
    removed: false
  };
  groups.push(group);
  fs.mkdirSync(group.persist, { recursive: true });
  fs.mkdirSync(group.evidenceDir, { recursive: true });
  const fullConfig = groupConfig(vars);
  const migrationConfig = JSON.parse(JSON.stringify(fullConfig));
  if (migrationConfig.vars) {
    delete migrationConfig.vars.QA_RUN_TOKEN;
    delete migrationConfig.vars.QA_FIXTURE_ORIGIN;
  }
  fs.writeFileSync(group.migrationConfigPath, JSON.stringify(migrationConfig, null, 2));

  group.configPath = group.migrationConfigPath;
  applyMigrations(group);
  group.coreSchema = verifyCoreSchema(group);
  group.configPath = path.join(group.root, "wrangler.qa.jsonc");
  fs.writeFileSync(group.configPath, JSON.stringify(fullConfig, null, 2));

  // Explicitly disable the inspector: multiple in-process groups otherwise
  // race for the default 127.0.0.1:9229 and workerd fails to bind.
  const startPromise = unstable_startWorker({
    config: group.configPath,
    dev: {
      persist: group.persist,
      remote: false,
      watch: false,
      liveReload: false,
      testScheduled: true,
      inspector: false,
      server: { hostname: "127.0.0.1", port: 0 }
    }
  });
  let worker;
  try {
    worker = await withTimeout(startPromise, START_TIMEOUT_MS, `${label} startWorker`);
  } catch (error) {
    // If the starter resolves after our timeout, dispose it so no worker leaks.
    void startPromise.then((lateWorker) => lateWorker.dispose()).catch(() => undefined);
    throw blockedError(`${label} startWorker failed: ${messageOf(error)}`);
  }
  group.worker = worker;
  ownSignals();
  try {
    await withTimeout(worker.ready, START_TIMEOUT_MS, `${label} worker.ready`);
  } catch (error) {
    try {
      await withTimeout(worker.dispose(), CLEANUP_TIMEOUT_MS, `${label} dispose after ready failure`);
    } catch {
      // Best effort; cleanup will also try to dispose it.
    }
    group.worker = null;
    throw blockedError(`${label} worker.ready failed: ${messageOf(error)}`);
  }
  const workerUrl = await worker.url;
  group.workerUrl = workerUrl ? String(workerUrl) : null;

  const health = await withTimeout(
    group.worker.fetch(`http://${WORKER_NAME}/health`),
    HEALTH_TIMEOUT_MS,
    `${label} health`
  ).catch((error) => {
    throw blockedError(`${label} health request failed: ${messageOf(error)}`);
  });
  const healthText = await health.text();
  let healthBody = null;
  try {
    healthBody = JSON.parse(healthText);
  } catch {
    healthBody = null;
  }
  if (health.status !== 200 || !healthBody || healthBody.ok !== true) {
    throw blockedError(`${label} health check failed: HTTP ${health.status} ${truncate(healthText)}`);
  }
  return group;
}

async function getGroup(label, vars) {
  if (groupVars.has(label) && JSON.stringify(groupVars.get(label)) !== JSON.stringify(vars)) {
    throw new Error(`group ${label} requested with different vars`);
  }
  groupVars.set(label, vars);
  if (!groupCache.has(label)) groupCache.set(label, startGroup(label, vars));
  return groupCache.get(label);
}

// ---------------------------------------------------------------------------
// QA control routes
// ---------------------------------------------------------------------------

async function control(group, pathname, params = {}, timeoutMs = CONTROL_TIMEOUT_MS) {
  const url = new URL(`http://${WORKER_NAME}${pathname}`);
  url.searchParams.set("token", RUN_TOKEN);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const response = await withTimeout(
    group.worker.fetch(url.toString()),
    timeoutMs,
    `${group.label}${pathname}`
  );
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

async function seedDefault(group, options = {}) {
  const params = { mode: "default" };
  if (options.cleanupDue) params.cleanupDue = "1";
  if (options.resetCursor) params.resetCursor = "1";
  if (options.releasedGuid) params.releasedGuid = options.releasedGuid;
  const result = await control(group, "/__qa/seed", params);
  expect(result.status === 200, `seed default failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function clearGate(group) {
  const result = await control(group, "/__qa/clear-gate");
  expect(result.status === 200, `clear-gate failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function snapshot(group) {
  const result = await control(group, "/__qa/snapshot");
  expect(result.status === 200, `snapshot failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function seedFirstSync(group) {
  const result = await control(group, "/__qa/seed", { mode: "first-sync" });
  expect(result.status === 200, `seed first-sync failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function seedFirstSyncRepair(group, guid) {
  const result = await control(group, "/__qa/seed", { mode: "first-sync-repair", guid });
  expect(result.status === 200, `seed first-sync-repair failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function seedNotifyScenario(group, scenario) {
  const result = await control(group, "/__qa/seed-notify", { scenario });
  expect(result.status === 200, `seed-notify(${scenario}) failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function seedBackfill(group, count) {
  const result = await control(group, "/__qa/seed-backfill", { count });
  expect(result.status === 200, `seed-backfill(${count}) failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function seedWindow(group, params = {}) {
  const result = await control(group, "/__qa/seed-window", params);
  expect(result.status === 200, `seed-window failed for ${group.label}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function consumeMessage(group, params, guid, timeoutMs = ROUND_TIMEOUT_MS) {
  const pathname = "/__qa/queue-consume";
  const url = new URL(`http://${WORKER_NAME}${pathname}`);
  url.searchParams.set("token", RUN_TOKEN);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const response = await withTimeout(
    group.worker.fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ guid })
    }),
    timeoutMs,
    `${group.label}${pathname}`
  );
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text };
}

function normalizeSql(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function d1Sqls(op) {
  return [normalizeSql(op.sql), ...(op.statements ?? []).map((statement) => normalizeSql(statement.sql))];
}

function hasSql(round, needle) {
  const target = normalizeSql(needle);
  return round.receipt.d1Ops.some((op) => d1Sqls(op).some((sql) => sql.includes(target)));
}

function opsMatching(round, needle) {
  const target = normalizeSql(needle);
  return round.receipt.d1Ops
    .map((op, index) => ({ op, index }))
    .filter(({ op }) => d1Sqls(op).some((sql) => sql.includes(target)));
}

function hasCleanupGateRead(round) {
  return round.receipt.d1Ops.some(
    (op) => op.op === "first" && normalizeSql(op.sql).includes("KEY = 'LAST_CLEANUP_AT'")
  );
}

function hasFirstSyncStateRead(round) {
  return hasSql(round, "AS GUIDS");
}

async function stageBits(group, round) {
  const dictionary = await stageDictionary(group);
  const attrs = attrMap(round.receipt);
  const bitmap = attrs["nd.abcd_stage_bitmap"];
  expect(typeof bitmap === "string" && bitmap.length === dictionary.bitmapLength, `${round.roundId} missing stage bitmap`);
  const has = (id) => {
    const index = dictionary.ids.indexOf(id);
    expect(index >= 0, `unknown stage id ${id}`);
    return (Number.parseInt(bitmap[Math.floor(index / 4)], 16) & (1 << (index % 4))) !== 0;
  };
  return { has, last: attrs["nd.abcd_stage_last"] };
}

async function probeSync(group, options) {
  const { roundId, fixtureMode = "ok", maxNewPosts = 1, cut } = options;
  setFixtureRound(roundId, fixtureMode);
  const params = { maxNewPosts };
  if (cut) params.cut = cut;
  const result = await control(group, "/__qa/probe-sync", params, ROUND_TIMEOUT_MS);
  expect(result.status === 200, `probe-sync failed (${roundId}): HTTP ${result.status} ${truncate(result.text)}`);
  return { body: result.body, rssRequests: rssRequestsFor(roundId) };
}

async function indexStatus(group, guids) {
  const result = await control(group, "/__qa/index-status", { guids: guids.join(",") });
  expect(result.status === 200, `index-status failed for ${guids.join(",")}: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body.rows;
}

async function controlPost(group, pathname, body, timeoutMs = CONTROL_TIMEOUT_MS) {
  const url = new URL(`http://${WORKER_NAME}${pathname}`);
  url.searchParams.set("token", RUN_TOKEN);
  const response = await withTimeout(
    group.worker.fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }),
    timeoutMs,
    `${group.label}${pathname}`
  );
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, text };
}

async function resetSearch(group, lastPostId, complete) {
  const result = await controlPost(group, "/__qa/reset-search", { lastPostId, complete });
  expect(result.status === 200, `reset-search failed: HTTP ${result.status} ${truncate(result.text)}`);
  return result.body;
}

async function registerTestUser(group, username) {
  const response = await group.worker.fetch(`http://${WORKER_NAME}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "qa-password-123" })
  });
  const text = await response.text();
  expect(response.status === 200, `register failed: HTTP ${response.status} ${truncate(text)}`);
  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie") ?? ""];
  let session = null;
  for (const cookie of cookies) {
    const match = /(?:^|,\s*)session=([^;]+)/.exec(cookie);
    if (match) {
      session = match[1];
      break;
    }
  }
  expect(session, `register did not set a session cookie: ${truncate(cookies.join(" | "))}`);
  return `session=${session}`;
}

async function searchPosts(group, cookie, query) {
  const url = new URL(`http://${WORKER_NAME}/api/posts`);
  url.searchParams.set("q", query);
  const response = await group.worker.fetch(url.toString(), { headers: { cookie } });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

async function startOffWorkerOnPersist(group) {
  if (group.worker) {
    const oldUrl = group.workerUrl;
    await withTimeout(group.worker.dispose(), CLEANUP_TIMEOUT_MS, `${group.label} dispose before off`);
    group.worker = null;
    group.disposed = true;
    const oldPortClosed = await isPortClosed(oldUrl);
    expect(oldPortClosed === true, `${group.label} v2 port still open after dispose: ${oldUrl}`);
    group.oldPortClosed = oldPortClosed;
  }
  const offRoot = path.join(group.root, "off-worker");
  fs.mkdirSync(offRoot, { recursive: true });
  const offConfig = path.join(offRoot, "wrangler.off.jsonc");
  fs.writeFileSync(offConfig, JSON.stringify(groupConfig({ INGEST_MODE: "inline", ABCD_EXPERIMENT: "0" }), null, 2));
  group.offRoot = offRoot;
  const startPromise = unstable_startWorker({
    config: offConfig,
    dev: {
      persist: group.persist,
      remote: false,
      watch: false,
      liveReload: false,
      testScheduled: true,
      inspector: false,
      server: { hostname: "127.0.0.1", port: 0 }
    }
  });
  let worker;
  try {
    worker = await withTimeout(startPromise, START_TIMEOUT_MS, `${group.label} off startWorker`);
  } catch (error) {
    void startPromise.then((lateWorker) => lateWorker.dispose()).catch(() => undefined);
    throw blockedError(`${group.label} off startWorker failed: ${messageOf(error)}`);
  }
  group.worker = worker;
  group.configPath = offConfig;
  group.disposed = false;
  ownSignals();
  await withTimeout(worker.ready, START_TIMEOUT_MS, `${group.label} off worker.ready`);
  const workerUrl = await worker.url;
  group.workerUrl = workerUrl ? String(workerUrl) : null;
  const health = await withTimeout(
    worker.fetch(`http://${WORKER_NAME}/health`),
    HEALTH_TIMEOUT_MS,
    `${group.label} off health`
  );
  const healthText = await health.text();
  let healthBody = null;
  try {
    healthBody = JSON.parse(healthText);
  } catch {
    healthBody = null;
  }
  expect(health.status === 200 && healthBody && healthBody.ok === true, `off worker health failed: HTTP ${health.status} ${truncate(healthText)}`);
  return group;
}

function assertNoBusinessWrites(round) {
  const ops = round.receipt.d1Ops;
  const writeBatches = ops.filter(
    (op) =>
      op.op === "batch" &&
      (op.statements ?? []).some((statement) => !normalizeSql(statement.sql).startsWith("SELECT"))
  );
  expect(
    writeBatches.length === 0,
    `${round.roundId} unexpected batch write(s): ${truncate(JSON.stringify(writeBatches.map((batch) => batch.statements)), 400)}`
  );
  for (const op of ops) {
    if (op.op !== "run") continue;
    const sql = normalizeSql(op.sql);
    const allowed =
      sql.startsWith("SELECT") ||
      sql.startsWith("INSERT INTO SYNC_STATE") ||
      sql.startsWith("DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?");
    expect(allowed, `${round.roundId} unexpected run write: ${truncate(op.sql, 200)}`);
  }
  for (const op of ops) {
    for (const sql of d1Sqls(op)) {
      expect(!sql.includes("INSERT OR IGNORE INTO POSTS"), `${round.roundId} wrote posts`);
      expect(!sql.includes("INSERT INTO POSTS_SEARCH"), `${round.roundId} wrote FTS rows`);
      expect(!sql.includes("RSS_FETCH_ATTEMPTS"), `${round.roundId} wrote rss_fetch_attempts`);
      expect(!sql.includes("UPDATE SEARCH_INDEX_STATE"), `${round.roundId} wrote search index state`);
    }
  }
}

const NOTIFICATION_CURSOR_KEYS = [
  "notification_cursor_post_id",
  "notification_cursor_subscription_id",
  "notification_cursor_channel"
];

function hasNotificationCursorWrite(round) {
  const hasCursorKey = (args) =>
    (args ?? []).some((value) => typeof value === "string" && value.startsWith("notification_cursor_"));
  return round.receipt.d1Ops.some(
    (op) =>
      hasCursorKey(op.syncArgs) ||
      (op.statements ?? []).some((statement) => hasCursorKey(statement.syncArgs)) ||
      /NOTIFICATION_CURSOR/i.test(op.sql)
  );
}

function hasNotificationCursorInit(round) {
  return round.receipt.d1Ops.some((op) => {
    if (op.op !== "batch" || !Array.isArray(op.statements) || op.statements.length !== 3) return false;
    const keys = new Set();
    for (const statement of op.statements) {
      if (!normalizeSql(statement.sql).startsWith("INSERT INTO SYNC_STATE")) return false;
      for (const value of statement.syncArgs ?? []) {
        if (typeof value === "string" && NOTIFICATION_CURSOR_KEYS.includes(value)) keys.add(value);
      }
    }
    return keys.size === NOTIFICATION_CURSOR_KEYS.length;
  });
}

function assertStructuralAnchor(cut, round) {
  const ops = round.receipt.d1Ops;
  const runs = ops.filter((op) => op.op === "run");
  if (cut === "A") {
    expect(ops.length === 1 && runs.length === 1, `${round.roundId} A expected only the gate claim, got ${ops.length} ops`);
    expect(normalizeSql(runs[0].sql).startsWith("INSERT INTO SYNC_STATE"), `${round.roundId} A gate claim SQL mismatch`);
    expect(round.rssRequests.length === 0, `${round.roundId} A must not fetch RSS`);
  } else if (cut === "B") {
    expect(round.rssRequests.length === 0, `${round.roundId} B must not fetch RSS`);
    assertMergedPreflight(round);
    assertNoLeaseSql(round);
    expect(!hasSql(round, "INSERT OR IGNORE INTO POSTS"), `${round.roundId} B wrote posts`);
    expect(!hasSql(round, "INSERT INTO POSTS_SEARCH"), `${round.roundId} B wrote FTS rows`);
  } else if (cut === "C") {
    expect(round.rssRequests.length === 1, `${round.roundId} C expected 1 RSS fetch, got ${round.rssRequests.length}`);
    expect(!hasSql(round, "INSERT OR IGNORE INTO POSTS"), `${round.roundId} C wrote posts`);
    expect(!hasSql(round, "INSERT INTO POSTS_SEARCH"), `${round.roundId} C wrote FTS rows`);
    assertNoBusinessWrites(round);
  } else if (cut === "D") {
    expect(round.rssRequests.length === 1, `${round.roundId} D expected 1 RSS fetch, got ${round.rssRequests.length}`);
    expect(hasSql(round, "INSERT OR IGNORE INTO POSTS"), `${round.roundId} D missing posts insert`);
    expect(hasSql(round, "INSERT INTO POSTS_SEARCH_TRIGRAM"), `${round.roundId} D missing FTS batch`);
    expect(hasSql(round, "LAST_SYNC_AT"), `${round.roundId} D missing success state`);
    expect(hasSql(round, "LAST_CLEANUP_AT"), `${round.roundId} D missing cleanup gate read`);
    expect(hasSql(round, "SUBSCRIPTIONS"), `${round.roundId} D missing notification snapshot read`);
  }
}

function projectOps(ops) {
  return ops.map((op) => ({
    op: op.op,
    sql: normalizeSql(op.sql),
    argsCount: op.argsCount,
    syncArgs: op.syncArgs ?? null,
    batchSize: op.batchSize ?? null,
    changes: op.changes ?? null,
    statements: (op.statements ?? []).map((statement) => ({
      sql: normalizeSql(statement.sql),
      changes: statement.changes ?? null,
      syncArgs: statement.syncArgs ?? null
    }))
  }));
}

function withoutTimingOps(ops) {
  return ops.filter((op) => !d1Sqls(op).some((sql) => sql.includes("LAST_CRON_TIMING")));
}

function compareD1Ops(leftOps, rightOps) {
  const leftHasTiming = leftOps.length !== withoutTimingOps(leftOps).length;
  const rightHasTiming = rightOps.length !== withoutTimingOps(rightOps).length;
  const left = projectOps(leftOps);
  const right = projectOps(rightOps);
  const equal = JSON.stringify(left) === JSON.stringify(right);
  let firstDiff = null;
  if (!equal) {
    const max = Math.max(left.length, right.length);
    for (let index = 0; index < max; index += 1) {
      if (JSON.stringify(left[index]) !== JSON.stringify(right[index])) {
        firstDiff = { index, v1: left[index] ?? null, v2: right[index] ?? null };
        break;
      }
    }
  }
  return {
    equal,
    timingSamplingDifference: leftHasTiming !== rightHasTiming,
    v1TimingWrite: leftHasTiming,
    v2TimingWrite: rightHasTiming,
    firstDiff
  };
}

// ---------------------------------------------------------------------------
// One round
// ---------------------------------------------------------------------------

async function runRound(group, options) {
  const {
    roundId,
    cron = SYNC_CRON,
    cut,
    off = false,
    fail,
    log,
    fixtureMode = "ok",
    clearGateBefore = false,
    probe = false,
    randomValue,
    duplicateReceipt = false,
    queueObservation = false,
    queueBinding = false,
    providerFail = false,
    skipLeasePostCheck = false,
    clock,
    clockMode,
    fakeSize,
    scheduledTime
  } = options;
  expect(typeof roundId === "string" && roundId.length > 0, "roundId is required");
  expect(off || queueObservation || typeof cut === "string", `round ${roundId} needs cut, off=1, or queue observation`);
  expect(!(clock && clockMode), `round ${roundId} clock and clockMode are mutually exclusive`);

  setFixtureRound(roundId, fixtureMode);
  const waiter = registerReceiptWaiter(roundId);
  const beginParams = { round: roundId };
  if (off) beginParams.off = "1";
  else if (queueObservation) beginParams.observe = "1";
  else beginParams.cut = cut;
  if (queueBinding) {
    if (!queueObservation) throw new Error(`round ${roundId} queueBinding requires queueObservation`);
    beginParams.queue = "1";
  }
  if (probe || off || queueObservation) beginParams.probe = "1";
  if (randomValue !== undefined) beginParams.random = String(randomValue);
  if (providerFail) beginParams.providerFail = "1";
  if (fail) beginParams.fail = fail;
  if (log !== undefined) beginParams.log = log ? "1" : "0";
  if (clock) beginParams.clock = clock;
  if (clockMode) beginParams.clockMode = clockMode;
  if (fakeSize !== undefined) beginParams.fakeSize = String(fakeSize);
  if (scheduledTime !== undefined) beginParams.scheduledTime = String(scheduledTime);

  let begin;
  try {
    begin = await control(group, "/__qa/begin", beginParams);
  } catch (error) {
    discardReceiptWaiter(roundId);
    throw error;
  }
  if (begin.status !== 200) {
    discardReceiptWaiter(roundId);
    throw new Error(`begin failed for ${roundId}: HTTP ${begin.status} ${truncate(begin.text)}`);
  }
  if (off) {
    expect(begin.body && begin.body.off === true, `begin off=1 response missing off:true (${truncate(begin.text)})`);
    expect(begin.body.cut === null, `begin off=1 response must have cut:null (${truncate(begin.text)})`);
    expect(begin.body.version === null, `begin off=1 response must have version:null (${truncate(begin.text)})`);
    expect(begin.body.probe === true, `begin off=1 response must probe (${truncate(begin.text)})`);
  } else if (queueObservation) {
    expect(begin.body && begin.body.queueObservation === true, `begin queue observation must set queueObservation:true (${truncate(begin.text)})`);
    expect(begin.body.cut === null, `begin queue observation must have cut:null (${truncate(begin.text)})`);
    expect(begin.body.version === null, `begin queue observation must have version:null (${truncate(begin.text)})`);
    expect(begin.body.probe === true, `begin queue observation must probe (${truncate(begin.text)})`);
    expect(begin.body.queueRound === queueBinding, `begin queueRound ${begin.body.queueRound} != ${queueBinding}`);
  } else {
    expect(begin.body && begin.body.cut === cut, `begin response cut ${begin.body && begin.body.cut} != ${cut}`);
    expect(begin.body.probe === probe, `begin response probe ${begin.body && begin.body.probe} != ${probe}`);
  }
  expect(begin.body && begin.body.random === (randomValue ?? null), `begin response random ${begin.body && begin.body.random} != ${randomValue ?? null}`);
  expect(
    begin.body && (begin.body.clockMode ?? null) === (clockMode ?? null),
    `begin response clockMode ${begin.body && begin.body.clockMode} != ${clockMode ?? null}`
  );
  const expectedClock = clock ? new Date(clock).toISOString() : null;
  expect(
    begin.body && (begin.body.clock ?? null) === expectedClock,
    `begin response clock ${begin.body && begin.body.clock} != ${expectedClock}`
  );
  expect(
    begin.body && (begin.body.fakeSize ?? null) === (fakeSize ?? null),
    `begin response fakeSize ${begin.body && begin.body.fakeSize} != ${fakeSize ?? null}`
  );
  expect(
    begin.body && (begin.body.scheduledTime ?? null) === (scheduledTime ?? null),
    `begin response scheduledTime ${begin.body && begin.body.scheduledTime} != ${scheduledTime ?? null}`
  );

  let clearGateResult = null;
  if (clearGateBefore) clearGateResult = await clearGate(group);

  const dispatchCallAt = Date.now();
  const dispatchPromise = (async () => {
    const response = await group.worker.fetch(
      `http://${WORKER_NAME}/__scheduled?cron=${encodeURIComponent(cron)}`
    );
    const text = await response.text();
    return { status: response.status, text, resolvedAt: Date.now() };
  })();

  const [receiptOutcome, dispatchOutcome] = await Promise.all([
    settle(withTimeout(waiter, ROUND_TIMEOUT_MS, `${roundId} receipt`)),
    settle(withTimeout(dispatchPromise, ROUND_TIMEOUT_MS, `${roundId} dispatch`))
  ]);

  let duplicateStatus = null;
  if (duplicateReceipt && receiptOutcome.ok) {
    const duplicateResponse = await fetch(`${fixtureOrigin}/receipt?token=${encodeURIComponent(RUN_TOKEN)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(receiptOutcome.value.receipt)
    });
    duplicateStatus = duplicateResponse.status;
    expect(duplicateStatus === 409, `duplicate receipt expected 409, got ${duplicateStatus}`);
  }

  const round = {
    roundId,
    cron,
    off,
    queueObservation,
    queueBinding,
    cut: cut ?? null,
    probe: probe || off || queueObservation,
    randomValue: randomValue ?? null,
    clockMode: clockMode ?? null,
    clock: clock ? new Date(clock).toISOString() : null,
    fakeSize: fakeSize ?? null,
    scheduledTime: scheduledTime ?? null,
    duplicateStatus,
    providerFail,
    fail: fail ?? null,
    log: log ?? null,
    fixtureMode,
    begin: begin.body,
    clearGate: clearGateResult,
    dispatchCallAt,
    receipt: receiptOutcome.ok ? receiptOutcome.value.receipt : null,
    receiptAckAt: receiptOutcome.ok ? receiptOutcome.value.ackAt : null,
    receiptError: receiptOutcome.ok ? null : messageOf(receiptOutcome.error),
    dispatch: dispatchOutcome.ok ? dispatchOutcome.value : null,
    dispatchError: dispatchOutcome.ok ? null : messageOf(dispatchOutcome.error),
    rssRequests: rssRequestsFor(roundId)
  };
  if (round.receipt && (round.off || !round.probe) && !skipLeasePostCheck) {
    const hasLease = leaseEntries(round.receipt.d1Ops).length > 0;
    if (hasLease) {
      const afterLease = await snapshot(group);
      expect(afterLease.lease === null, `${roundId} lease still present after receipt: ${truncate(afterLease.lease)}`);
      assertLeaseLifecycle(round);
      round.leaseAfter = afterLease.lease;
    }
  }

  round.evidencePath = path.join(group.evidenceDir, `${sanitize(roundId)}.json`);
  fs.writeFileSync(round.evidencePath, JSON.stringify(round, null, 2));
  return round;
}

function leaseEntries(ops) {
  const entries = [];
  ops.forEach((op, index) => {
    if (op.op === "batch") {
      for (const statement of op.statements ?? []) {
        if ((statement.syncArgs ?? []).includes("db_prune_lease")) {
          entries.push({ index, sql: statement.sql, changes: statement.changes });
        }
      }
      return;
    }
    if ((op.syncArgs ?? []).includes("db_prune_lease")) {
      entries.push({ index, sql: op.sql, changes: op.changes });
    }
  });
  return entries;
}

function assertLeaseLifecycle(round) {
  const entries = leaseEntries(round.receipt.d1Ops);
  if (entries.length === 0) return false;
  const release = entries
    .filter((entry) => normalizeSql(entry.sql).startsWith("DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?"))
    .pop();
  expect(release, `${round.roundId} acquired a lease but has no conditional release`);
  expect(release.changes === 1, `${round.roundId} lease release changes ${release.changes} != 1`);
  expect(release.index === entries[entries.length - 1].index, `${round.roundId} lease release is not the last lease write`);
  return true;
}

function summarizeReceipt(receipt) {
  if (!receipt) return null;
  return {
    roundId: receipt.roundId,
    cron: receipt.cron,
    role: receipt.role,
    scheduledTime: receipt.scheduledTime,
    drawCalls: receipt.drawCalls,
    spanAttributes: receipt.spanAttributes,
    d1Faults: receipt.d1Faults,
    drained: receipt.drained,
    drain: receipt.drain,
    marker: receipt.marker,
    snapshot: receipt.snapshot,
    d1Ops: projectOps(receipt.d1Ops),
    handlerError: receipt.handlerError,
    controlError: receipt.controlError
  };
}

function recordRound(ctx, round) {
  ctx.roundIds.push(round.roundId);
  if (round.evidencePath) ctx.evidencePaths.push(round.evidencePath);
  ctx.rounds.push({
    roundId: round.roundId,
    cron: round.cron,
    cut: round.cut,
    off: round.off,
    probe: round.probe,
    randomValue: round.randomValue,
    scheduledTime: round.scheduledTime ?? null,
    duplicateStatus: round.duplicateStatus ?? null,
    fixtureMode: round.fixtureMode,
    begin: round.begin,
    clearGate: round.clearGate,
    dispatch: round.dispatch
      ? { status: round.dispatch.status, text: round.dispatch.text, resolvedAt: round.dispatch.resolvedAt }
      : null,
    dispatchError: round.dispatchError,
    receiptAckAt: round.receiptAckAt,
    receiptError: round.receiptError,
    leaseAfter: round.leaseAfter ?? null,
    fixtureRequests: round.rssRequests,
    receipt: summarizeReceipt(round.receipt)
  });
  return round;
}

function assertDispatchAndReceipt(round, expected) {
  expect(round.dispatchError === null, `${round.roundId} dispatch failed: ${round.dispatchError}`);
  expect(round.dispatch !== null, `${round.roundId} missing dispatch result`);
  expect(round.dispatch.status === 200, `${round.roundId} dispatch HTTP ${round.dispatch.status}`);
  expect(
    /Ran scheduled event/i.test(round.dispatch.text ?? ""),
    `${round.roundId} dispatch body did not say "Ran scheduled event": ${truncate(round.dispatch.text)}`
  );
  expect(round.receiptError === null, `${round.roundId} receipt failed: ${round.receiptError}`);
  expect(round.receipt !== null, `${round.roundId} missing receipt`);
  expect(round.receipt.roundId === round.roundId, `${round.roundId} receipt roundId mismatch`);
  expect(round.receipt.cron === round.cron, `${round.roundId} receipt cron ${round.receipt.cron} != ${round.cron}`);
  expect(round.receipt.handlerError === null, `${round.roundId} handlerError: ${round.receipt.handlerError}`);
  expect(round.receipt.controlError === null, `${round.roundId} controlError: ${round.receipt.controlError}`);
  expect(round.receipt.drained === true, `${round.roundId} waitUntil drain incomplete`);
  expect(round.receipt.marker && round.receipt.marker.roundId === round.roundId, `${round.roundId} marker mismatch`);
  expect(round.receipt.snapshot, `${round.roundId} missing bounded snapshot`);
  expect(
    Array.isArray(round.receipt.snapshot.fts) &&
      round.receipt.snapshot.fts.includes("posts_search_trigram") &&
      round.receipt.snapshot.fts.includes("posts_search_bigrams"),
    `${round.roundId} FTS tables missing from snapshot`
  );
  if (expected.drawCalls !== undefined) {
    expect(round.receipt.drawCalls === expected.drawCalls, `${round.roundId} drawCalls ${round.receipt.drawCalls} != ${expected.drawCalls}`);
  }
  if (expected.role) {
    expect(round.receipt.role === expected.role, `${round.roundId} role ${round.receipt.role} != ${expected.role}`);
  }
  if (expected.spanEmpty) {
    expect(round.receipt.spanAttributes.length === 0, `${round.roundId} expected empty spanAttributes`);
  }
  if (expected.cut) {
    const attrs = attrMap(round.receipt);
    const expectedPath = expected.path ?? expected.cut;
    const expectedTag = expected.tag ?? "inline-v2";
    expect(attrs["nd.abcd_experiment"] === expectedTag, `${round.roundId} missing ${expectedTag} tag`);
    expect(attrs["nd.abcd_cut"] === expected.cut, `${round.roundId} nd.abcd_cut ${attrs["nd.abcd_cut"]} != ${expected.cut}`);
    expect(attrs["nd.abcd_path"] === expectedPath, `${round.roundId} nd.abcd_path ${attrs["nd.abcd_path"]} != ${expectedPath}`);
  }
  if (expected.spanEmpty || expected.tag === "inline-v1" || expected.tag === "inline-v2") {
    assertNoStageAttrs(round);
  }
  if (round.receiptAckAt !== null && round.dispatch) {
    expect(
      round.receiptAckAt <= round.dispatch.resolvedAt,
      `${round.roundId} ACK ${round.receiptAckAt} was not before dispatch resolution ${round.dispatch.resolvedAt}`
    );
  }
}

// ---------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------

async function runScenario(name, fn) {
  const ctx = { roundIds: [], evidencePaths: [], rounds: [] };
  const started = Date.now();
  try {
    const details = await fn(ctx);
    const status = details && details.blocked ? "BLOCKED" : "PASS";
    const evidencePath = ctx.evidencePaths[ctx.evidencePaths.length - 1] ?? null;
    scenarios.push({
      name,
      status,
      roundId: ctx.roundIds.join(","),
      evidencePath,
      ms: Date.now() - started,
      details: details ?? null,
      rounds: ctx.rounds
    });
    console.log(
      `${status} ${name} ${ctx.roundIds.join(",")} evidence=${evidencePath ?? "(none)"} (${Date.now() - started}ms)`
    );
  } catch (error) {
    const status = error && error.blocked ? "BLOCKED" : "FAIL";
    const evidencePath = ctx.evidencePaths[ctx.evidencePaths.length - 1] ?? null;
    scenarios.push({
      name,
      status,
      roundId: ctx.roundIds.join(","),
      evidencePath,
      ms: Date.now() - started,
      error: messageOf(error),
      rounds: ctx.rounds
    });
    console.log(
      `${status} ${name} ${ctx.roundIds.join(",")} evidence=${evidencePath ?? "(none)"} (${Date.now() - started}ms): ${messageOf(error)}`
    );
  }
}

// ---------------------------------------------------------------------------
// Stage 1: P0 + gate/annotation
// ---------------------------------------------------------------------------

async function runP0Smoke(ctx) {
  const group = await getGroup("v2-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  await seedDefault(group);

  const round1 = recordRound(
    ctx,
    await runRound(group, {
      roundId: `p0-${RUN_STAMP}-a1`,
      cut: "A",
      fixtureMode: "ok",
      log: true
    })
  );
  assertDispatchAndReceipt(round1, { drawCalls: 1, cut: "A", path: "A", role: "sync" });
  expect(round1.rssRequests.length === 0, "P0 cut A must not fetch RSS");
  const snapBetween = await snapshot(group);
  expect(snapBetween.marker && snapBetween.marker.roundId === round1.roundId, "snapshot between rounds did not read r1 marker");
  expect(snapBetween.posts === 0, `snapshot between posts ${snapBetween.posts} != 0`);
  expect(snapBetween.searchComplete === 1, `snapshot between searchComplete ${snapBetween.searchComplete} != 1`);
  expect(snapBetween.lease === null, "snapshot between must have no lease");

  await clearGate(group);
  const round2 = recordRound(
    ctx,
    await runRound(group, {
      roundId: `p0-${RUN_STAMP}-a2`,
      cut: "A",
      fixtureMode: "ok",
      log: true
    })
  );
  assertDispatchAndReceipt(round2, { drawCalls: 1, cut: "A", path: "A", role: "sync" });
  const snapAfter = await snapshot(group);
  expect(snapAfter.marker && snapAfter.marker.roundId === round2.roundId, "snapshot after rounds did not read r2 marker");
  expect(snapAfter.posts === 0, `snapshot after posts ${snapAfter.posts} != 0`);
  expect(snapAfter.lease === null, "snapshot after must have no lease");

  return { snapBetween, snapAfter };
}

async function runOffWinner(ctx) {
  const group = await getGroup("off", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "0" });
  await seedDefault(group);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `off-winner-${RUN_STAMP}`,
      off: true,
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, spanEmpty: true, role: "sync" });
  expect(round.receipt.spanAttributes.length === 0, "off winner must have no span attribute writes");
  expect(round.rssRequests.length >= 1, "off winner should run the full path and fetch RSS");
  expect(round.receipt.snapshot.posts >= 1, `off winner inserted ${round.receipt.snapshot.posts} posts; expected >=1`);
  return { rssRequests: round.rssRequests.length, posts: round.receipt.snapshot.posts };
}

function scheduledMinute(round) {
  const value = round.receipt && round.receipt.scheduledTime;
  expect(typeof value === "number" && Number.isFinite(value), `${round.roundId} missing scheduledTime`);
  return Math.floor(value / 60000).toString();
}

async function runV2Loser(ctx) {
  const group = await getGroup("v2-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await seedDefault(group);
    const primer = recordRound(
      ctx,
      await runRound(group, {
        roundId: `loser-primer-${RUN_STAMP}-${attempt}`,
        cut: "A",
        fixtureMode: "ok",
        log: true
      })
    );
    assertDispatchAndReceipt(primer, { drawCalls: 1, cut: "A", path: "A", role: "sync" });
    const primerSnapshot = await snapshot(group);
    const primerMinute = primerSnapshot.inlineTickMinute;
    expect(primerMinute !== null && /^\d+$/.test(primerMinute), `primer missing inline tick minute: ${truncate(JSON.stringify(primerSnapshot))}`);
    const primerScheduled = scheduledMinute(primer);
    expect(primerMinute === primerScheduled, `primer gate minute ${primerMinute} != scheduledTime minute ${primerScheduled}`);
    const loser = recordRound(
      ctx,
      await runRound(group, {
        roundId: `loser-${RUN_STAMP}-${attempt}`,
        cut: "A",
        fixtureMode: "ok",
        log: true,
        probe: true
      })
    );
    if (loser.receipt.drawCalls === 0) {
      assertDispatchAndReceipt(loser, { role: "sync" });
      expect(loser.receipt.spanAttributes.length === 0, "loser must have no span attribute writes");
      return { attempt, primerDrawCalls: primer.receipt.drawCalls, primerMinute };
    }
    const loserSnapshot = await snapshot(group);
    const loserMinute = loserSnapshot.inlineTickMinute;
    expect(loserMinute !== null && /^\d+$/.test(loserMinute), `loser missing/illegal inline tick minute: ${truncate(JSON.stringify(loserSnapshot))}`);
    const loserScheduled = scheduledMinute(loser);
    expect(loserMinute === loserScheduled, `loser gate minute ${loserMinute} != scheduledTime minute ${loserScheduled}`);
    if (loserScheduled !== primerScheduled) {
      lastError = new Error(
        `loser won after the scheduled minute changed ${primerScheduled} -> ${loserScheduled} (gate ${primerMinute} -> ${loserMinute})`
      );
      continue;
    }
    throw new Error(
      `loser won in the same scheduled minute ${primerScheduled} (gate ${primerMinute}, drawCalls=${loser.receipt.drawCalls}); not a rollover retry`
    );
  }
  throw lastError ?? new Error("v2 loser did not produce a gate loss");
}

async function runQueueMaintenance(ctx) {
  const group = await getGroup("queue", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "1" });
  await seedDefault(group);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `queue-maintenance-${RUN_STAMP}`,
      cron: MAINTENANCE_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, spanEmpty: true, role: "maintenance" });
  expect(round.rssRequests.length === 0, "queue maintenance must not fetch RSS");
  return { rssRequests: round.rssRequests.length, role: round.receipt.role };
}

async function runActiveV2Cuts(ctx) {
  const group = await getGroup("v2-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  await seedDefault(group);
  const cuts = ["A", "B", "C2", "C", "D", "D_no_fts"];
  const rounds = [];
  for (const cut of cuts) {
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `cut-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        log: true,
        clearGateBefore: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync" });
    if (cut === "A" || cut === "B") {
      expect(round.rssRequests.length === 0, `cut ${cut} must not fetch RSS`);
    } else {
      expect(round.rssRequests.length >= 1, `cut ${cut} should fetch RSS`);
    }
    rounds.push({ cut, roundId: round.roundId, path: attrMap(round.receipt)["nd.abcd_path"] });
  }
  return { rounds };
}

function assertNoLeaseSql(round) {
  expect(!hasSql(round, "WHERE SYNC_STATE.VALUE = ''"), `${round.roundId} acquired a prune lease`);
  expect(!hasSql(round, "DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?"), `${round.roundId} released a prune lease`);
}

function assertMergedPreflight(round) {
  expect(hasSql(round, "AS INDEX_VALUE"), `${round.roundId} missing merged preflight state row`);
  expect(hasSql(round, "AS ORPHANS_VALUE"), `${round.roundId} missing merged preflight orphan flag`);
  expect(hasSql(round, "AS FIRST_SYNC_DONE"), `${round.roundId} missing merged preflight first_sync_done read`);
  expect(hasSql(round, "AS FIRST_SYNC_INCOMPLETE"), `${round.roundId} missing merged preflight first_sync_incomplete read`);
  expect(hasSql(round, "AS LAST_CLEANUP_AT"), `${round.roundId} missing merged preflight last_cleanup_at read`);
  expect(hasSql(round, "FROM APP_SETTINGS WHERE KEY IN"), `${round.roundId} missing merged preflight settings`);
  expect(hasSql(round, "SELECT 1"), `${round.roundId} missing merged preflight size probe`);
}

function assertV3Boundaries(cut, round) {
  if (cut === "A" || cut === "B_state_prelease" || cut === "B_lease_acquire" || cut === "B") {
    expect(round.rssRequests.length === 0, `${round.roundId} ${cut} must not fetch RSS`);
  } else {
    expect(round.rssRequests.length === 1, `${round.roundId} ${cut} expected 1 RSS request, got ${round.rssRequests.length}`);
  }
  if (cut === "A") {
    expect(round.receipt.d1Ops.length === 1, `${round.roundId} A expected only the gate claim, got ${round.receipt.d1Ops.length} ops`);
    expect(round.receipt.d1Ops[0].op === "run", `${round.roundId} A expected a run op`);
    expect(normalizeSql(round.receipt.d1Ops[0].sql).startsWith("INSERT INTO SYNC_STATE"), `${round.roundId} A gate claim SQL mismatch`);
    return;
  }
  if (cut === "B_state_prelease" || cut === "B_lease_acquire" || cut === "B") {
    assertMergedPreflight(round);
    assertNoLeaseSql(round);
    expect(!hasSql(round, "INSERT OR IGNORE INTO POSTS"), `${round.roundId} ${cut} wrote posts`);
    return;
  }
  if (cut === "D") {
    assertStructuralAnchor("D", round);
    assertNoLeaseSql(round);
    return;
  }
  assertNoBusinessWrites(round);
  assertNoLeaseSql(round);
  if (cut === "C2_feed_dedupe") {
    expect(!hasSql(round, "SELECT GUID FROM POSTS WHERE GUID IN"), `${round.roundId} C2_feed_dedupe queried existing GUIDs`);
  }
  if (cut === "C2_existing_query" || cut === "C2" || cut === "C") {
    expect(hasSql(round, "SELECT GUID FROM POSTS WHERE GUID IN"), `${round.roundId} ${cut} missing existing-GUID query`);
  }
}

async function runV3GateMatrix(ctx) {
  const group = await getGroup("v3-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  await seedDefault(group);
  const rounds = [];
  for (const cut of V3_INLINE_CUTS) {
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `v3-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        log: true,
        clearGateBefore: true,
        randomValue: 0
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync", tag: "inline-v3" });
    await assertStageAttrs(group, round, V3_CUT_STAGES[cut]);
    assertV3Boundaries(cut, round);
    if (cut === "D") {
      expect(round.receipt.snapshot.posts >= 1, `${round.roundId} D did not insert a post`);
      expect(round.receipt.snapshot.searchIndex && round.receipt.snapshot.searchIndex.complete === 1, `${round.roundId} D complete != 1`);
    }
    rounds.push({ cut, roundId: round.roundId, path: attrMap(round.receipt)["nd.abcd_path"] });
  }
  return { rounds };
}

async function runV3ReleaseFailed(ctx) {
  const group = await getGroup("v3-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  await seedDefault(group, { resetCursor: true });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-release-failed-${RUN_STAMP}`,
      cut: "D",
      fail: "release-once",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window",
      fakeSize: WINDOW_PRUNE_FAKE_SIZE,
      skipLeasePostCheck: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  await assertStageAttrs(group, round, V3_D_RELEASE_FAILED_STAGES);
  expect(
    round.receipt.d1Faults && round.receipt.d1Faults.matched >= 1 && round.receipt.d1Faults.injected === 1,
    `${round.roundId} release fault ${JSON.stringify(round.receipt.d1Faults)}`
  );
  expect(hasSql(round, "INSERT OR IGNORE INTO POSTS"), `${round.roundId} release-failed D business write missing`);
  const bits = await stageBits(group, round);
  expect(bits.has("finally_release"), `${round.roundId} release-failed missing finally_release`);
  expect(!bits.has("backfill_page"), `${round.roundId} background ran after a failed release`);
  expect(!bits.has("orphan_tri"), `${round.roundId} FTS orphan cleanup ran after a failed release`);
  const stillLeased = await snapshot(group);
  expect(stillLeased.lease !== null, `${round.roundId} failed release did not leave the lease present`);
  await clearGate(group);
  const cleared = await snapshot(group);
  expect(cleared.lease === null, `${round.roundId} QA cleanup did not clear the lease`);
  return { leasePresentBeforeCleanup: stillLeased.lease !== null };
}

async function runV3ReleaseBeforeBackground(ctx) {
  const group = await getGroup("v3-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  await seedDefault(group);
  // complete=0 forces the run-local backfill, which must run only after the
  // raw-batch release has already removed the lease.
  await resetSearch(group, 0, 0);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-delayed-release-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window",
      fakeSize: WINDOW_PRUNE_FAKE_SIZE
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  await assertStageContainsFrom(group, round.roundId, round.receipt.spanAttributes, V3_RELEASE_BEFORE_BG_REQUIRED, V3_RELEASE_BEFORE_BG_FORBIDDEN);
  const bits = await stageBits(group, round);
  expect(
    ["backfill_page", "backfill_nonempty", "backfill_empty_complete", "backfill_index_cursor"].includes(bits.last),
    `${round.roundId} last stage ${bits.last} is not a background backfill stage`
  );
  expect(round.receipt.drained === true, `${round.roundId} background chain did not drain`);
  const releaseOps = opsMatching(round, "DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?");
  expect(releaseOps.length === 1, `${round.roundId} expected exactly one release, got ${releaseOps.length}`);
  const releaseIndex = releaseOps[0].index;
  const backgroundFts = opsMatching(round, "INSERT INTO POSTS_SEARCH_TRIGRAM").filter(({ index }) => index > releaseIndex);
  expect(backgroundFts.length >= 1, `${round.roundId} no backfill FTS write after the release`);
  const snap = await snapshot(group);
  expect(snap.lease === null, `${round.roundId} lease still present after release`);
  expect(snap.searchComplete === 0, `${round.roundId} nonempty backfill should leave complete=0, got ${snap.searchComplete}`);
  return { last: bits.last, drained: round.receipt.drained, searchComplete: snap.searchComplete };
}

async function runV3Loser(ctx) {
  const group = await getGroup("v3-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await seedDefault(group);
    const primer = recordRound(
      ctx,
      await runRound(group, {
        roundId: `v3-loser-primer-${RUN_STAMP}-${attempt}`,
        cut: "A",
        fixtureMode: "ok",
        log: true
      })
    );
    assertDispatchAndReceipt(primer, { drawCalls: 1, cut: "A", path: "A", role: "sync", tag: "inline-v3" });
    await assertStageAttrs(group, primer, V3_CUT_STAGES.A);
    const primerSnapshot = await snapshot(group);
    const primerMinute = primerSnapshot.inlineTickMinute;
    expect(primerMinute !== null && /^\d+$/.test(primerMinute), `primer missing inline tick minute: ${truncate(JSON.stringify(primerSnapshot))}`);
    const primerScheduled = scheduledMinute(primer);
    expect(primerMinute === primerScheduled, `primer gate minute ${primerMinute} != scheduled minute ${primerScheduled}`);

    const loser = recordRound(
      ctx,
      await runRound(group, {
        roundId: `v3-loser-${RUN_STAMP}-${attempt}`,
        cut: "A",
        fixtureMode: "ok",
        log: true,
        probe: true
      })
    );
    if (loser.receipt.drawCalls === 0) {
      assertDispatchAndReceipt(loser, { role: "sync" });
      const attrs = attrMap(loser.receipt);
      expect(attrs["nd.abcd_experiment"] === "inline-v3", `${loser.roundId} loser missing inline-v3 tag`);
      expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `${loser.roundId} loser must not carry a cut`);
      await assertStageAttrs(group, loser, { ids: stageIds(["route", "gate_duplicate"]), last: "gate_duplicate" });
      return { attempt, primerDrawCalls: primer.receipt.drawCalls, primerMinute };
    }
    const loserSnapshot = await snapshot(group);
    const loserMinute = loserSnapshot.inlineTickMinute;
    expect(loserMinute !== null && /^\d+$/.test(loserMinute), `loser missing/illegal inline tick minute: ${truncate(JSON.stringify(loserSnapshot))}`);
    const loserScheduled = scheduledMinute(loser);
    expect(loserMinute === loserScheduled, `loser gate minute ${loserMinute} != scheduled minute ${loserScheduled}`);
    if (loserScheduled !== primerScheduled) {
      lastError = new Error(
        `v3 loser won after the scheduled minute changed ${primerScheduled} -> ${loserScheduled} (gate ${primerMinute} -> ${loserMinute})`
      );
      continue;
    }
    throw new Error(
      `v3 loser won in the same scheduled minute ${primerScheduled} (gate ${primerMinute}, drawCalls=${loser.receipt.drawCalls}); not a rollover retry`
    );
  }
  throw lastError ?? new Error("v3 loser did not produce a gate loss");
}

async function runV3QueueObservation(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  await seedDefault(group);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-observation-${RUN_STAMP}`,
      cron: MAINTENANCE_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "maintenance" });
  const attrs = attrMap(round.receipt);
  expect(round.receipt.queueObservation === true, `${round.roundId} receipt queueObservation != true`);
  expect(attrs["nd.abcd_experiment"] === "queue-v3", `${round.roundId} missing queue-v3 tag`);
  expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `${round.roundId} queue-v3 must not carry a cut`);
  await assertStageAttrs(group, round, {
    ids: stageIds(["maintenance_eligibility"]),
    last: "maintenance_eligibility"
  });
  expect(round.rssRequests.length === 0, "queue-v3 maintenance must not fetch RSS");
  return { role: round.receipt.role, rssRequests: round.rssRequests.length };
}

async function runV3QueueProducer(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  const plan = [
    ["1", [1, 1, 1, 1, 1]],
    ["3", [3, 2]],
    ["5", [5]]
  ];
  const results = [];
  for (const [itemsPerMessage, expectedMessages] of plan) {
    await seedDefault(group);
    const roundId = `v3-produce-${itemsPerMessage}-${RUN_STAMP}`;
    setFixtureRound(roundId, "multi:5");
    const result = await control(group, "/__qa/queue-produce", { itemsPerMessage }, ROUND_TIMEOUT_MS);
    expect(result.status === 200, `queue-produce(${itemsPerMessage}) failed: HTTP ${result.status} ${truncate(result.text)}`);
    const body = result.body;
    expect(body && body.ok === true, `queue-produce(${itemsPerMessage}) not ok: ${truncate(result.text)}`);
    expect(
      JSON.stringify(body.messages) === JSON.stringify(expectedMessages),
      `queue-produce(${itemsPerMessage}) messages ${JSON.stringify(body.messages)} != ${JSON.stringify(expectedMessages)}`
    );
    const attrs = attrMap({ spanAttributes: body.spanAttributes });
    expect(attrs["nd.abcd_experiment"] === "queue-v3", `queue-produce(${itemsPerMessage}) missing queue-v3 tag`);
    expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `queue-produce(${itemsPerMessage}) must not carry a cut`);
    await assertStageAttrsFrom(group, roundId, body.spanAttributes, V3_QUEUE_PRODUCER_STAGES);
    results.push({ case: `items-${itemsPerMessage}`, messages: body.messages });
  }

  // A later sendBatch group failure must preserve the earlier groups and
  // surface the failure; 101 messages force the 100 + 1 group boundary.
  const partialRound = `v3-produce-partial-${RUN_STAMP}`;
  const partial = await control(group, "/__qa/queue-send-partial");
  expect(partial.status === 200 && partial.body && partial.body.ok === false, `partial send control failed: ${truncate(partial.text)}`);
  expect(partial.body.sent === 100, `partial send preserved ${partial.body.sent} messages != 100`);
  expect(
    typeof partial.body.error === "string" && partial.body.error.includes("QA queue send failure"),
    `partial send error ${truncate(JSON.stringify(partial.body))}`
  );
  await assertStageAttrsFrom(group, partialRound, partial.body.spanAttributes, V3_QUEUE_SEND_PARTIAL_STAGES);
  results.push({ case: "partial-send", sent: partial.body.sent });

  // Empty first-sync snapshot: the producer persists the snapshot before dispatch.
  await seedFirstSync(group);
  const firstSyncRound = `v3-produce-first-sync-${RUN_STAMP}`;
  setFixtureRound(firstSyncRound, "ok");
  const firstSync = await control(group, "/__qa/queue-produce", { itemsPerMessage: "5" }, ROUND_TIMEOUT_MS);
  expect(firstSync.status === 200 && firstSync.body && firstSync.body.ok === true, `first-sync produce failed: ${truncate(firstSync.text)}`);
  expect(JSON.stringify(firstSync.body.messages) === JSON.stringify([1]), `first-sync produce messages ${JSON.stringify(firstSync.body.messages)} != [1]`);
  expect(firstSync.body.result && firstSync.body.result.firstSync === true, "first-sync produce did not report firstSync");
  await assertStageAttrsFrom(group, firstSyncRound, firstSync.body.spanAttributes, V3_QUEUE_PRODUCER_FIRST_SYNC_STAGES);
  results.push({ case: "first-sync-write", messages: firstSync.body.messages });

  // A persisted snapshot with an invalid window start forces the repair branch.
  const repairGuid = `qa-first-repair-${RUN_STAMP}`;
  await seedFirstSyncRepair(group, repairGuid);
  const repairRound = `v3-produce-first-repair-${RUN_STAMP}`;
  setFixtureRound(repairRound, `fixed:${repairGuid}`);
  const repair = await control(group, "/__qa/queue-produce", { itemsPerMessage: "5" }, ROUND_TIMEOUT_MS);
  expect(repair.status === 200 && repair.body && repair.body.ok === true, `first-sync-repair produce failed: ${truncate(repair.text)}`);
  expect(JSON.stringify(repair.body.messages) === JSON.stringify([1]), `first-sync-repair produce messages ${JSON.stringify(repair.body.messages)} != [1]`);
  expect(repair.body.result && repair.body.result.firstSync === true, "first-sync-repair produce did not report firstSync");
  await assertStageAttrsFrom(group, repairRound, repair.body.spanAttributes, V3_QUEUE_PRODUCER_FIRST_SYNC_STAGES);
  results.push({ case: "first-sync-repair", messages: repair.body.messages });

  // A single item over the 120KiB hard cap is recorded and never transported.
  await seedDefault(group);
  const oversizeRound = `v3-produce-oversize-${RUN_STAMP}`;
  setFixtureRound(oversizeRound, "oversize");
  const oversize = await control(group, "/__qa/queue-produce", { itemsPerMessage: "5" }, ROUND_TIMEOUT_MS);
  expect(oversize.status === 200 && oversize.body && oversize.body.ok === true, `oversize produce failed: ${truncate(oversize.text)}`);
  expect(JSON.stringify(oversize.body.messages) === JSON.stringify([]), `oversize produce messages ${JSON.stringify(oversize.body.messages)} != []`);
  expect(
    oversize.body.result && oversize.body.result.timings && oversize.body.result.timings.enqueuedItems === 0,
    `oversize produce enqueued items: ${truncate(JSON.stringify(oversize.body.result))}`
  );
  await assertStageAttrsFrom(group, oversizeRound, oversize.body.spanAttributes, V3_QUEUE_PRODUCER_OVERSIZE_STAGES);
  results.push({ case: "oversize", messages: oversize.body.messages });

  return { results };
}

async function runV3QueueSyncRound(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  await seedDefault(group);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-sync-${RUN_STAMP}`,
      cron: SYNC_CRON,
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      queueObservation: true,
      queueBinding: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "sync" });
  const attrs = attrMap(round.receipt);
  expect(attrs["nd.abcd_experiment"] === "queue-v3", `${round.roundId} missing queue-v3 tag`);
  expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `${round.roundId} queue-v3 sync must not carry a cut`);
  await assertStageAttrs(group, round, V3_QUEUE_SYNC_STAGES);
  expect(round.rssRequests.length === 1, `${round.roundId} expected 1 RSS request, got ${round.rssRequests.length}`);
  expect(JSON.stringify(round.receipt.queueSent) === JSON.stringify([1]), `${round.roundId} queueSent ${JSON.stringify(round.receipt.queueSent)} != [1]`);
  expect(hasSql(round, "AS FIRST_SYNC_INCOMPLETE"), `${round.roundId} merged preflight did not read first_sync_incomplete`);
  expect(hasSql(round, "AS LAST_CLEANUP_AT"), `${round.roundId} merged preflight did not read last_cleanup_at`);
  expect(!hasFirstSyncStateRead(round), `${round.roundId} done=1 hint still queried loadFirstSyncState`);
  expect(!hasCleanupGateRead(round), `${round.roundId} cleanup repeated the gate SELECT despite merged preflight`);
  const afterLease = await snapshot(group);
  expect(afterLease.lease === null, `${round.roundId} queue sync lease not released: ${truncate(afterLease.lease)}`);
  assertLeaseLifecycle(round);

  // first_sync_done=1 plus a timeout-release audit: the hint keeps the audit
  // exclusions, so a later feed appearance is still not enqueued.
  const releasedGuid = `qa-released-${RUN_STAMP}`;
  await seedDefault(group, { releasedGuid });
  const beforeReleased = await snapshot(group);
  const releasedRound = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-sync-released-${RUN_STAMP}`,
      cron: SYNC_CRON,
      fixtureMode: `fixed:${releasedGuid}`,
      log: true,
      randomValue: 0,
      queueObservation: true,
      queueBinding: true
    })
  );
  assertDispatchAndReceipt(releasedRound, { drawCalls: 0, role: "sync" });
  expect(!hasFirstSyncStateRead(releasedRound), `${releasedRound.roundId} released audit hint queried loadFirstSyncState`);
  expect(hasSql(releasedRound, "AS FIRST_SYNC_INCOMPLETE"), `${releasedRound.roundId} missing first_sync_incomplete preflight read`);
  expect(JSON.stringify(releasedRound.receipt.queueSent) === JSON.stringify([]), `${releasedRound.roundId} released GUID was enqueued: ${JSON.stringify(releasedRound.receipt.queueSent)}`);
  const afterReleased = await snapshot(group);
  expect(afterReleased.posts === beforeReleased.posts, `${releasedRound.roundId} released GUID inserted a post`);

  // Preflight failure disables both shortcuts: loadFirstSyncState and the
  // cleanup gate SELECT run conservatively.
  const fallbackGuid = `qa-queue-fallback-${RUN_STAMP}`;
  await seedDefault(group);
  const fallbackRound = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-sync-fallback-${RUN_STAMP}`,
      cron: SYNC_CRON,
      fixtureMode: `fixed:${fallbackGuid}`,
      fail: "preflight-once",
      log: true,
      randomValue: 0,
      queueObservation: true,
      queueBinding: true
    })
  );
  assertDispatchAndReceipt(fallbackRound, { drawCalls: 0, role: "sync" });
  expect(
    fallbackRound.receipt.d1Faults && fallbackRound.receipt.d1Faults.matched === 1 && fallbackRound.receipt.d1Faults.injected === 1,
    `${fallbackRound.roundId} preflight fault ${JSON.stringify(fallbackRound.receipt.d1Faults)}`
  );
  expect(hasFirstSyncStateRead(fallbackRound), `${fallbackRound.roundId} fallback did not load first-sync state`);
  expect(hasCleanupGateRead(fallbackRound), `${fallbackRound.roundId} fallback did not read the cleanup gate`);
  expect(JSON.stringify(fallbackRound.receipt.queueSent) === JSON.stringify([1]), `${fallbackRound.roundId} fallback queueSent ${JSON.stringify(fallbackRound.receipt.queueSent)} != [1]`);

  // first_sync_done missing/0 still calls loadFirstSyncState (no hint).
  const bootstrapGuid = `qa-queue-bootstrap-${RUN_STAMP}`;
  await seedFirstSync(group);
  const bootstrapRound = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-sync-bootstrap-${RUN_STAMP}`,
      cron: SYNC_CRON,
      fixtureMode: `fixed:${bootstrapGuid}`,
      log: true,
      randomValue: 0,
      queueObservation: true,
      queueBinding: true
    })
  );
  assertDispatchAndReceipt(bootstrapRound, { drawCalls: 0, role: "sync" });
  expect(hasFirstSyncStateRead(bootstrapRound), `${bootstrapRound.roundId} bootstrap did not load first-sync state`);
  expect(JSON.stringify(bootstrapRound.receipt.queueSent) === JSON.stringify([1]), `${bootstrapRound.roundId} bootstrap queueSent ${JSON.stringify(bootstrapRound.receipt.queueSent)} != [1]`);
  await seedDefault(group);
  return { queueSent: round.receipt.queueSent };
}

async function runV3QueueConsumer(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  const emptied = await control(group, "/__qa/seed", { mode: "empty" });
  expect(emptied.status === 200, `queue-v3 consumer seed empty failed: HTTP ${emptied.status} ${truncate(emptied.text)}`);
  await seedDefault(group);

  // Normal valid message: post row, both FTS rowids, required_fields, fts_batch, ACK.
  const guid = `qa-v3-consume-${RUN_STAMP}`;
  const result = await consumeMessage(group, { mode: "valid" }, guid);
  expect(result.status === 200, `queue-consume failed: HTTP ${result.status} ${truncate(result.text)}`);
  const body = result.body;
  expect(body && body.ok === true, `queue-consume not ok: ${truncate(result.text)}`);
  expect(Array.isArray(body.acked) && body.acked.includes(guid), `queue-consume did not ACK ${guid}: ${truncate(JSON.stringify(body))}`);
  expect(Array.isArray(body.retried) && body.retried.length === 0, `queue-consume unexpectedly retried: ${truncate(JSON.stringify(body.retried))}`);
  const attrs = attrMap({ spanAttributes: body.spanAttributes });
  expect(attrs["nd.abcd_experiment"] === "queue-v3", "queue-consume missing queue-v3 tag");
  expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), "queue-consume must not carry a cut");
  await assertStageAttrsFrom(group, "v3-consume-valid", body.spanAttributes, V3_QUEUE_CONSUMER_STAGES);
  let rows = await indexStatus(group, [guid]);
  expect(rows.length === 1, `v3-consume-valid missing post: ${JSON.stringify(rows)}`);
  expect(rows[0].hasTri === 1 && rows[0].hasBi === 1, `v3-consume-valid FTS rowids incomplete: ${JSON.stringify(rows[0])}`);

  // Replay is idempotent but still repairs both FTS rows.
  const replay = await consumeMessage(group, { mode: "valid" }, guid);
  expect(replay.status === 200 && replay.body && replay.body.ok === true, `queue-consume replay failed: ${truncate(replay.text)}`);
  expect(Array.isArray(replay.body.acked) && replay.body.acked.includes(guid), "queue-consume replay did not ACK");
  await assertStageAttrsFrom(group, "v3-consume-replay", replay.body.spanAttributes, V3_QUEUE_CONSUMER_STAGES);
  rows = await indexStatus(group, [guid]);
  expect(rows[0] && rows[0].hasTri === 1 && rows[0].hasBi === 1, `queue-consume replay lost FTS rows: ${JSON.stringify(rows)}`);

  // FTS failure: error + complete=0 persist first, then the repair mark is ACKed.
  const failGuid = `qa-v3-consume-fts-fail-${RUN_STAMP}`;
  const fail = await consumeMessage(group, { mode: "valid", fail: "fts-once" }, failGuid);
  expect(fail.status === 200 && fail.body && fail.body.ok === true, `queue-consume fts-once failed: ${truncate(fail.text)}`);
  expect(
    fail.body.faults && fail.body.faults.matched >= 1 && fail.body.faults.injected === 1,
    `queue-consume fts-once faults ${JSON.stringify(fail.body.faults)}`
  );
  expect(Array.isArray(fail.body.acked) && fail.body.acked.includes(failGuid), "queue-consume fts-once did not ACK the repair mark");
  expect(
    Array.isArray(fail.body.retried) && fail.body.retried.length === 0,
    `queue-consume fts-once unexpectedly retried: ${truncate(JSON.stringify(fail.body.retried))}`
  );
  await assertStageAttrsFrom(group, "v3-consume-fts-fail", fail.body.spanAttributes, V3_QUEUE_CONSUMER_FTS_FAIL_STAGES);
  rows = await indexStatus(group, [failGuid]);
  expect(rows.length === 1, `v3-consume-fts-fail missing post: ${JSON.stringify(rows)}`);
  expect(rows[0].hasTri === 0 && rows[0].hasBi === 0, `v3-consume-fts-fail unexpectedly indexed: ${JSON.stringify(rows[0])}`);
  const failedSnapshot = await snapshot(group);
  expect(failedSnapshot.searchComplete === 0, `queue-consume fts-once complete ${failedSnapshot.searchComplete} != 0`);

  // Retrying without the fault indexes both tables and ACKs.
  const recovered = await consumeMessage(group, { mode: "valid" }, failGuid);
  expect(recovered.status === 200 && recovered.body && recovered.body.ok === true, `queue-consume recovery failed: ${truncate(recovered.text)}`);
  expect(Array.isArray(recovered.body.acked) && recovered.body.acked.includes(failGuid), "queue-consume recovery did not ACK");
  await assertStageAttrsFrom(group, "v3-consume-recovered", recovered.body.spanAttributes, V3_QUEUE_CONSUMER_STAGES);
  rows = await indexStatus(group, [failGuid]);
  expect(rows[0] && rows[0].hasTri === 1 && rows[0].hasBi === 1, `queue-consume recovery FTS rowids incomplete: ${JSON.stringify(rows)}`);

  // First FTS prepare failure: fts_sql_prepare is attempted, but bigram input
  // and the batch are not. The post remains inserted and complete=0 repairs it.
  const prepareGuid = `qa-v3-consume-prepare-fail-${RUN_STAMP}`;
  const prepareFail = await consumeMessage(group, { mode: "valid", fail: "fts-prepare-once" }, prepareGuid);
  expect(prepareFail.status === 200 && prepareFail.body && prepareFail.body.ok === true, `queue-consume prepare-fail failed: ${truncate(prepareFail.text)}`);
  expect(
    prepareFail.body.faults && prepareFail.body.faults.matched >= 1 && prepareFail.body.faults.injected === 1,
    `queue-consume prepare-fail faults ${JSON.stringify(prepareFail.body.faults)}`
  );
  expect(Array.isArray(prepareFail.body.acked) && prepareFail.body.acked.includes(prepareGuid), "queue-consume prepare-fail did not ACK");
  expect(
    Array.isArray(prepareFail.body.retried) && prepareFail.body.retried.length === 0,
    `queue-consume prepare-fail unexpectedly retried: ${truncate(JSON.stringify(prepareFail.body.retried))}`
  );
  await assertStageAttrsFrom(group, "v3-consume-prepare-fail", prepareFail.body.spanAttributes, V3_QUEUE_CONSUMER_FTS_PREPARE_FAIL_STAGES);
  rows = await indexStatus(group, [prepareGuid]);
  expect(rows.length === 1, `v3-consume-prepare-fail missing post: ${JSON.stringify(rows)}`);
  expect(rows[0].hasTri === 0 && rows[0].hasBi === 0, `v3-consume-prepare-fail unexpectedly indexed: ${JSON.stringify(rows[0])}`);
  const prepareSnapshot = await snapshot(group);
  expect(prepareSnapshot.searchComplete === 0, `queue-consume prepare-fail complete ${prepareSnapshot.searchComplete} != 0`);

  // A failed repair-mark write must retry, not ACK: the post is already
  // inserted but complete=0 was not persisted, so the queue must redeliver.
  const retryGuid = `qa-v3-consume-repair-fail-${RUN_STAMP}`;
  const repairFail = await consumeMessage(group, { mode: "valid", fail: "fts-repair-once" }, retryGuid);
  expect(repairFail.status === 200 && repairFail.body && repairFail.body.ok === true, `queue-consume repair-fail failed: ${truncate(repairFail.text)}`);
  expect(
    repairFail.body.faults && repairFail.body.faults.matched >= 2 && repairFail.body.faults.injected === 2,
    `queue-consume repair-fail faults ${JSON.stringify(repairFail.body.faults)}`
  );
  expect(
    Array.isArray(repairFail.body.retried) && repairFail.body.retried.includes(retryGuid),
    `queue-consume repair-fail did not retry: ${truncate(JSON.stringify(repairFail.body))}`
  );
  expect(
    !Array.isArray(repairFail.body.acked) || !repairFail.body.acked.includes(retryGuid),
    "queue-consume repair-fail ACKed an unindexed post"
  );
  await assertStageAttrsFrom(group, "v3-consume-repair-fail", repairFail.body.spanAttributes, V3_QUEUE_CONSUMER_FTS_FAIL_STAGES);
  rows = await indexStatus(group, [retryGuid]);
  expect(rows.length === 1, `v3-consume-repair-fail missing post: ${JSON.stringify(rows)}`);
  expect(rows[0].hasTri === 0 && rows[0].hasBi === 0, `v3-consume-repair-fail unexpectedly indexed: ${JSON.stringify(rows[0])}`);

  const retryRecovered = await consumeMessage(group, { mode: "valid" }, retryGuid);
  expect(retryRecovered.status === 200 && retryRecovered.body && retryRecovered.body.ok === true, `queue-consume repair-retry failed: ${truncate(retryRecovered.text)}`);
  expect(Array.isArray(retryRecovered.body.acked) && retryRecovered.body.acked.includes(retryGuid), "queue-consume repair-retry did not ACK");
  await assertStageAttrsFrom(group, "v3-consume-repair-recovered", retryRecovered.body.spanAttributes, V3_QUEUE_CONSUMER_STAGES);
  rows = await indexStatus(group, [retryGuid]);
  expect(rows[0] && rows[0].hasTri === 1 && rows[0].hasBi === 1, `queue-consume repair-retry FTS rowids incomplete: ${JSON.stringify(rows)}`);

  // Missing title/link: required_fields runs, the item is skipped, and no FTS
  // attempt happens, so fts_batch stays absent.
  const missingGuid = `qa-v3-consume-missing-${RUN_STAMP}`;
  const missing = await consumeMessage(group, { mode: "missing-field" }, missingGuid);
  expect(missing.status === 200 && missing.body && missing.body.ok === true, `queue-consume missing-field failed: ${truncate(missing.text)}`);
  expect(Array.isArray(missing.body.acked) && missing.body.acked.includes(missingGuid), "queue-consume missing-field did not ACK");
  await assertStageAttrsFrom(group, "v3-consume-missing", missing.body.spanAttributes, V3_QUEUE_CONSUMER_MISSING_STAGES);
  rows = await indexStatus(group, [missingGuid]);
  expect(rows.length === 0, `queue-consume missing-field inserted a post: ${JSON.stringify(rows)}`);

  // Empty items fail the envelope validator before any field parsing.
  const invalidGuid = `qa-v3-consume-invalid-${RUN_STAMP}`;
  const invalid = await consumeMessage(group, { mode: "invalid-empty" }, invalidGuid);
  expect(invalid.status === 200 && invalid.body && invalid.body.ok === true, `queue-consume invalid-empty failed: ${truncate(invalid.text)}`);
  expect(Array.isArray(invalid.body.acked) && invalid.body.acked.includes(invalidGuid), "queue-consume invalid-empty did not ACK");
  await assertStageAttrsFrom(group, "v3-consume-invalid", invalid.body.spanAttributes, V3_QUEUE_CONSUMER_INVALID_STAGES);

  return { guid, failGuid, missingGuid, invalidGuid };
}

async function runV3QueueNotify(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  const results = {};

  // Subscribed post: both channels enabled but unconfigured, so each send is
  // skipped without an external request and the cursor advances past the post.
  let seeded = await seedNotifyScenario(group, "basic");
  let round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-notify-basic-${RUN_STAMP}`,
      cron: NOTIFY_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "notify" });
  let attrs = attrMap(round.receipt);
  expect(attrs["nd.abcd_experiment"] === "queue-v3", `${round.roundId} missing queue-v3 tag`);
  expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `${round.roundId} queue-v3 notify must not carry a cut`);
  await assertStageAttrs(group, round, V3_QUEUE_NOTIFY_SUBSCRIBED_STAGES);
  expect(round.rssRequests.length === 0, "queue-v3 notify must not fetch RSS");
  let snap = await snapshot(group);
  expect(snap.pushLogs === 2, `${round.roundId} pushLogs ${snap.pushLogs} != 2`);
  expect(
    snap.notificationCursor.postId === String(seeded.postIds[0] + 1),
    `${round.roundId} cursor postId ${snap.notificationCursor.postId} != ${seeded.postIds[0] + 1}`
  );
  results.basic = { pushLogs: snap.pushLogs, cursor: snap.notificationCursor };

  // 20-attempt boundary: 11 subscriptions x 2 enabled channels defers the 21st
  // attempt, so the cursor stops inside the same post.
  seeded = await seedNotifyScenario(group, "attempts");
  round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-notify-attempts-${RUN_STAMP}`,
      cron: NOTIFY_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "notify" });
  await assertStageAttrs(group, round, V3_QUEUE_NOTIFY_SUBSCRIBED_STAGES);
  snap = await snapshot(group);
  expect(snap.pushLogs === 20, `${round.roundId} pushLogs ${snap.pushLogs} != 20`);
  expect(snap.notificationCursor.postId === String(seeded.postIds[0]), `${round.roundId} attempt cursor advanced past the post`);
  expect(
    snap.notificationCursor.subscriptionId === String(seeded.subIds[10]),
    `${round.roundId} attempt cursor sub ${snap.notificationCursor.subscriptionId} != ${seeded.subIds[10]}`
  );
  results.attempts = { pushLogs: snap.pushLogs, cursor: snap.notificationCursor };

  // 500-match boundary: 20 posts x 26 disabled-channel subscriptions defers the
  // 501st match unit, so the cursor stops inside the last post with no sends.
  seeded = await seedNotifyScenario(group, "matches");
  round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-notify-matches-${RUN_STAMP}`,
      cron: NOTIFY_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "notify" });
  await assertStageAttrs(group, round, V3_QUEUE_NOTIFY_MATCH_STAGES);
  snap = await snapshot(group);
  expect(snap.pushLogs === 0, `${round.roundId} match boundary wrote push logs: ${snap.pushLogs}`);
  expect(
    snap.notificationCursor.postId === String(seeded.postIds[19]),
    `${round.roundId} match cursor post ${snap.notificationCursor.postId} != ${seeded.postIds[19]}`
  );
  expect(
    snap.notificationCursor.subscriptionId === String(seeded.subIds[6]),
    `${round.roundId} match cursor sub ${snap.notificationCursor.subscriptionId} != ${seeded.subIds[6]}`
  );
  results.matches = { pushLogs: snap.pushLogs, cursor: snap.notificationCursor };

  // Configured Brevo endpoint returns 503 locally. The external failure is
  // recorded even though no real provider is contacted.
  seeded = await seedNotifyScenario(group, "provider");
  round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-notify-provider-fail-${RUN_STAMP}`,
      cron: NOTIFY_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true,
      providerFail: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "notify" });
  await assertStageAttrs(group, round, V3_QUEUE_NOTIFY_PROVIDER_FAIL_STAGES);
  snap = await snapshot(group);
  expect(snap.pushLogs === 1, `${round.roundId} pushLogs ${snap.pushLogs} != 1`);
  expect(snap.notificationCursor.postId === String(seeded.postIds[0]), `${round.roundId} provider-fail cursor post advanced`);
  expect(
    snap.notificationCursor.subscriptionId === String(seeded.subIds[0]),
    `${round.roundId} provider-fail cursor sub ${snap.notificationCursor.subscriptionId} != ${seeded.subIds[0]}`
  );
  expect(snap.notificationCursor.channel === "email", `${round.roundId} provider-fail cursor channel ${snap.notificationCursor.channel} != email`);
  results.providerFailure = { pushLogs: snap.pushLogs, cursor: snap.notificationCursor };

  // The provider failure plus a failed push-log write must still keep the
  // external_failure bit and must not advance the cursor.
  seeded = await seedNotifyScenario(group, "provider");
  round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-notify-pushlog-fail-${RUN_STAMP}`,
      cron: NOTIFY_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true,
      providerFail: true,
      fail: "pushlog-once"
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "notify" });
  await assertStageAttrs(group, round, V3_QUEUE_NOTIFY_PUSHLOG_FAIL_STAGES);
  snap = await snapshot(group);
  expect(snap.pushLogs === 0, `${round.roundId} pushLogs ${snap.pushLogs} != 0`);
  expect(snap.notificationCursor.postId === String(seeded.postIds[0]), `${round.roundId} pushlog-fail cursor post advanced`);
  expect(
    snap.notificationCursor.subscriptionId === "0",
    `${round.roundId} pushlog-fail cursor sub ${snap.notificationCursor.subscriptionId} != 0`
  );
  expect(snap.notificationCursor.channel === "", `${round.roundId} pushlog-fail cursor channel ${snap.notificationCursor.channel} != empty`);
  results.pushlogFailure = { pushLogs: snap.pushLogs, cursor: snap.notificationCursor };

  return results;
}

async function runV3QueueMaintenanceBackfill(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  const emptied = await control(group, "/__qa/seed", { mode: "empty" });
  expect(emptied.status === 200, `queue-v3 maintenance seed empty failed: HTTP ${emptied.status} ${truncate(emptied.text)}`);
  await seedDefault(group, { resetCursor: true });
  await resetSearch(group, 0, 0);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-backfill-${RUN_STAMP}`,
      cron: MAINTENANCE_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "maintenance" });
  const attrs = attrMap(round.receipt);
  expect(attrs["nd.abcd_experiment"] === "queue-v3", `${round.roundId} missing queue-v3 tag`);
  expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `${round.roundId} queue-v3 maintenance must not carry a cut`);
  await assertStageAttrs(group, round, V3_MAINTENANCE_BACKFILL_STAGES);
  expect(round.receipt.snapshot.searchIndex && round.receipt.snapshot.searchIndex.complete === 1, `${round.roundId} maintenance did not complete the empty backfill`);
  return { complete: round.receipt.snapshot.searchIndex.complete };
}

async function runV3QueueMaintenanceNonempty(ctx) {
  const group = await getGroup("queue-v3", { INGEST_MODE: "queue", ABCD_EXPERIMENT: "3" });
  const seeded = await seedBackfill(group, 5);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-backfill-nonempty-${RUN_STAMP}`,
      cron: MAINTENANCE_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, role: "maintenance" });
  const attrs = attrMap(round.receipt);
  expect(attrs["nd.abcd_experiment"] === "queue-v3", `${round.roundId} missing queue-v3 tag`);
  expect(!Object.prototype.hasOwnProperty.call(attrs, "nd.abcd_cut"), `${round.roundId} queue-v3 maintenance must not carry a cut`);
  await assertStageAttrs(group, round, V3_MAINTENANCE_NONEMPTY_STAGES);
  const searchIndex = round.receipt.snapshot.searchIndex;
  expect(searchIndex && searchIndex.lastPostId === seeded.postIds[4], `${round.roundId} backfill cursor ${searchIndex && searchIndex.lastPostId} != ${seeded.postIds[4]}`);
  expect(searchIndex && searchIndex.complete === 0, `${round.roundId} backfill complete ${searchIndex && searchIndex.complete} != 0`);
  const rows = await indexStatus(group, seeded.guids);
  expect(rows.length === 5, `nonempty backfill rows ${rows.length} != 5`);
  expect(rows.every((row) => row.hasTri === 1 && row.hasBi === 1), `nonempty backfill FTS rows incomplete: ${JSON.stringify(rows)}`);

  // The next round finds no posts past the cursor and completes the backfill.
  const done = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-queue-backfill-done-${RUN_STAMP}`,
      cron: MAINTENANCE_CRON,
      fixtureMode: "ok",
      log: true,
      queueObservation: true
    })
  );
  assertDispatchAndReceipt(done, { drawCalls: 0, role: "maintenance" });
  await assertStageAttrs(group, done, V3_MAINTENANCE_BACKFILL_STAGES);
  const doneIndex = done.receipt.snapshot.searchIndex;
  expect(doneIndex && doneIndex.complete === 1, `${done.roundId} backfill did not complete`);
  expect(doneIndex && doneIndex.lastPostId === seeded.postIds[4], `${done.roundId} cursor moved on an empty page`);
  return { postIds: seeded.postIds, guids: seeded.guids };
}

async function runV3Cleanup(ctx) {
  // Reuse the already-migrated inline-v3 group: the cleanup scenario seeds its
  // own cleanup-due state, and a fresh group adds a flaky wrangler CLI startup.
  const group = await getGroup("v3-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  await seedDefault(group, { cleanupDue: true, resetCursor: true });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-cleanup-D-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true,
      randomValue: 0
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  await assertStageAttrs(group, round, V3_CLEANUP_STAGES);
  assertStructuralAnchor("D", round);
  for (const needle of [
    "DELETE FROM RSS_FETCH_ATTEMPTS",
    "DELETE FROM READ_STATES",
    "DELETE FROM PUSH_LOGS",
    "DELETE FROM ADMIN_SESSIONS",
    "DELETE FROM SESSIONS",
    "LAST_CLEANUP_AT"
  ]) {
    expect(hasSql(round, needle), `${round.roundId} cleanup missing ${needle}`);
  }
  return { roundId: round.roundId };
}

async function runV3Prune(ctx) {
  const group = await getGroup("v3-prune", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  const seeded = await control(group, "/__qa/seed", { mode: "prune-candidates", count: 30 });
  expect(seeded.status === 200, `prune seed failed: HTTP ${seeded.status} ${truncate(seeded.text)}`);
  const result = await control(group, "/__qa/prune", {}, ROUND_TIMEOUT_MS);
  expect(result.status === 200, `prune call failed: HTTP ${result.status} ${truncate(result.text)}`);
  const body = result.body;
  expect(body && body.ok === true, `prune call not ok: ${truncate(result.text)}`);
  expect(body.postsBefore === 30, `prune postsBefore ${body.postsBefore} != 30`);
  expect(body.postsAfter === 0, `prune postsAfter ${body.postsAfter} != 0`);
  expect(body.result && body.result.deletedThisRun === 30, `prune deletedThisRun ${body.result && body.result.deletedThisRun} != 30`);
  expect(body.result && body.result.indexState === "2", `prune indexState ${body.result && body.result.indexState} != 2`);
  await assertStageAttrsFrom(group, "v3-prune", body.spanAttributes, V3_PRUNE_DELETE_STAGES);
  return { deleted: body.result.deletedThisRun, postsAfter: body.postsAfter };
}

async function runV3IndexBuild(ctx) {
  const group = await getGroup("v3-index", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  await seedDefault(group, { resetCursor: true });
  const result = await control(group, "/__qa/index-build", {}, ROUND_TIMEOUT_MS);
  expect(result.status === 200, `index-build failed: HTTP ${result.status} ${truncate(result.text)}`);
  const body = result.body;
  expect(body && body.ok === true, `index-build not ok: ${truncate(result.text)}`);
  expect(body.result && body.result.state === "2", `index-build state ${body.result && body.result.state} != 2`);
  await assertStageAttrsFrom(group, "v3-index-build", body.spanAttributes, {
    ids: stageIds(["ddl", "verify", "state_commit"]),
    last: "state_commit"
  });
  return { state: body.result.state };
}

const WINDOW_GROUP_VARS = { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" };

function utcIsoAt(hours, minutes, seconds = 0, ms = 0) {
  const value = new Date();
  value.setUTCHours(hours, minutes, seconds, ms);
  return value.toISOString();
}

function minuteKeyOf(ms) {
  return Math.floor(ms / 60000).toString();
}

async function waitFor(predicate, label, timeoutMs = ROUND_TIMEOUT_MS * 2) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${label} timed out after ${timeoutMs}ms`);
    await delay(200);
  }
}

async function leaseOpCounts(round) {
  let acquire = 0;
  let refresh = 0;
  let release = 0;
  for (const op of round.receipt.d1Ops) {
    const sqls = d1Sqls(op);
    const touched =
      (op.syncArgs ?? []).includes("db_prune_lease") ||
      (op.statements ?? []).some((statement) => (statement.syncArgs ?? []).includes("db_prune_lease"));
    if (!touched) continue;
    if (sqls.some((sql) => sql.includes("WHERE SYNC_STATE.VALUE = ''"))) acquire += 1;
    else if (sqls.some((sql) => sql.startsWith("UPDATE SYNC_STATE SET UPDATED_AT = ? WHERE KEY = ? AND VALUE = ?"))) refresh += 1;
    else if (sqls.some((sql) => sql.startsWith("DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?"))) release += 1;
  }
  return { acquire, refresh, release };
}

function releaseBatch(round) {
  return round.receipt.d1Ops.find(
    (op) =>
      op.op === "batch" &&
      (op.statements ?? []).some(
        (statement) =>
          normalizeSql(statement.sql).startsWith("DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?") &&
          (statement.syncArgs ?? []).includes("db_prune_lease")
      )
  );
}

function releaseActiveValue(batch) {
  const statement = (batch?.statements ?? []).find((entry) => (entry.syncArgs ?? [])[0] === "db_prune_active");
  return statement ? statement.syncArgs[1] : null;
}

async function runWindowSkipOutside(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);
  await seedWindow(group, { state: "2", active: "1", searchComplete: "0" });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-skip-outside-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "outside"
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  const bits = await stageBits(group, round);
  expect(bits.has("state_read") && bits.has("cap_decision"), `${round.roundId} missing merged preflight stages`);
  expect(!bits.has("lease_acquire") && !bits.has("lease_contended"), `${round.roundId} acquired a lease outside the window`);
  expect(!bits.has("finally_release") && !bits.has("index_size_check"), `${round.roundId} ran the prune branch outside the window`);
  expect(bits.has("backfill_page"), `${round.roundId} backfill did not run despite a stale active flag`);
  const counts = await leaseOpCounts(round);
  expect(counts.acquire === 0 && counts.refresh === 0 && counts.release === 0, `${round.roundId} lease ops outside window: ${JSON.stringify(counts)}`);
  expect(!hasSql(round, "DELETE FROM POSTS WHERE"), `${round.roundId} pruned outside the window`);
  expect(!hasCleanupGateRead(round), `${round.roundId} repeated the cleanup gate SELECT despite merged preflight`);
  expect(!hasSql(round, "DELETE FROM RSS_FETCH_ATTEMPTS"), `${round.roundId} ran cleanup with a fresh last_cleanup_at`);
  const snap = await snapshot(group);
  const timing = snap.lastCronTiming;
  expect(snap.indexState === "2", `${round.roundId} indexState ${snap.indexState} != 2`);
  expect(snap.pruneActive === true, `${round.roundId} stale active flag was not preserved`);
  expect(snap.lease === null, `${round.roundId} lease present outside the window`);
  expect(snap.searchComplete === 0, `${round.roundId} nonempty backfill should leave complete=0`);
  expect(timing && timing.timings, `${round.roundId} missing last_cron_timing`);
  expect(timing.timings.windowOpen === false, `${round.roundId} windowOpen ${timing.timings.windowOpen} != false`);
  expect(typeof timing.timings.mergedPreflightMs === "number", `${round.roundId} missing mergedPreflightMs timing`);
  expect(timing.sampleRate === 2 && timing.sampled === true && timing.forced === false, `${round.roundId} timing sampling metadata ${JSON.stringify({ sampleRate: timing.sampleRate, sampled: timing.sampled, forced: timing.forced })}`);
  expect(
    snap.indexState === "2" && timing.timings.windowOpen === false,
    `${round.roundId} pruneWindowSkipped must be true for state 2 outside the window`
  );
  return { indexState: snap.indexState, searchComplete: snap.searchComplete, pruneActive: snap.pruneActive };
}

async function runWindowState0(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);
  await seedWindow(group, { state: "0", updatedAt: utcIsoAt(12, 0), dropIndex: "1", searchComplete: "1" });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-state0-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window"
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  await assertStageAttrs(group, round, {
    ids: stageIds([
      "route", "gate_win", "state_read", "cap_decision", "wait_first", "fetch_first", "body_decode",
      "split", "guid_extract", "feed_dedupe", "existing_query", "existing_filter", "cap_select",
      "candidate_parse", "field_parse", "html_sanitize", "text_extract", "retained_candidate",
      "posts_prepare_bind", "fts_premark", "posts_batch", "posts_changes", "fts_input_bigram",
      "fts_sql_prepare", "fts_batch", "fts_restore", "sync_success", "prefix_budget",
      "notify_snapshot", "first_cursor_init", "cursor_commit", "claim", "ddl", "verify", "state_commit"
    ]),
    last: "state_commit"
  });
  assertNoLeaseSql(round);
  expect(round.rssRequests.length === 1, `${round.roundId} expected 1 RSS request, got ${round.rssRequests.length}`);
  expect(!hasSql(round, "DELETE FROM RSS_FETCH_ATTEMPTS"), `${round.roundId} cleanup ran before the state-0 build return`);
  const snap = await snapshot(group);
  expect(snap.indexState === "2", `${round.roundId} state 0 did not build/verify to 2: ${snap.indexState}`);
  expect(snap.lease === null, `${round.roundId} lease present during a state-0 build`);
  expect(snap.posts >= 1, `${round.roundId} state-0 round did not sync a post`);
  return { indexState: snap.indexState, posts: snap.posts };
}

async function runWindowState1Start(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);
  await seedWindow(group, { state: "1", updatedAt: new Date().toISOString(), searchComplete: "1" });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-state1-start-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "outside"
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "state_recovery", role: "sync", tag: "inline-v3" });
  await assertStageAttrs(group, round, {
    ids: stageIds(["route", "gate_win", "state_read", "state_recovery"]),
    last: "state_recovery"
  });
  assertNoLeaseSql(round);
  expect(round.rssRequests.length === 0, `${round.roundId} state-1 recovery fetched RSS`);
  for (const needle of ["INSERT OR IGNORE INTO POSTS", "DELETE FROM RSS_FETCH_ATTEMPTS", "DELETE FROM READ_STATES", "LAST_CRON_TIMING"]) {
    expect(!hasSql(round, needle), `${round.roundId} state-1 recovery ran ${needle}`);
  }
  const snap = await snapshot(group);
  expect(snap.indexState === "2", `${round.roundId} state-1 recovery did not promote: ${snap.indexState}`);
  expect(snap.lease === null, `${round.roundId} state-1 recovery took a lease`);
  return { indexState: snap.indexState };
}

const WINDOW_PRUNE_FAKE_SIZE = 500_000_000;
const WINDOW_BELOW_THRESHOLD_FAKE_SIZE = 300_000_000;

async function runWindowBelowThreshold(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);
  await seedWindow(group, { state: "2", searchComplete: "1" });
  const before = await snapshot(group);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-below-threshold-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window",
      fakeSize: WINDOW_BELOW_THRESHOLD_FAKE_SIZE
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  const bits = await stageBits(group, round);
  for (const id of ["state_read", "cap_decision", "prune_admit", "bg_plan"]) {
    expect(bits.has(id), `${round.roundId} missing ${id}`);
  }
  for (const id of ["lease_acquire", "lease_contended", "index_size_check", "finally_release", "candidate_page", "delete_batch"]) {
    expect(!bits.has(id), `${round.roundId} ran ${id} below the prune threshold`);
  }
  const counts = await leaseOpCounts(round);
  expect(counts.acquire === 0 && counts.refresh === 0 && counts.release === 0, `${round.roundId} lease ops below threshold: ${JSON.stringify(counts)}`);
  expect(!hasSql(round, "PRAGMA INDEX_INFO"), `${round.roundId} checked the prune index below threshold`);
  expect(!hasSql(round, "DELETE FROM POSTS WHERE"), `${round.roundId} pruned below threshold`);
  expect(!hasCleanupGateRead(round), `${round.roundId} repeated the cleanup gate SELECT despite merged preflight`);
  const snap = await snapshot(group);
  expect(snap.lease === null, `${round.roundId} lease present after below-threshold skip`);
  expect(snap.posts === before.posts + 1, `${round.roundId} posts ${snap.posts} != ${before.posts + 1}`);
  expect(snap.indexState === "2", `${round.roundId} indexState ${snap.indexState} != 2`);
  expect(snap.pruneActive === false, `${round.roundId} unexpected active flag below threshold`);
  const timing = snap.lastCronTiming;
  expect(timing && timing.timings && timing.timings.windowOpen === true, `${round.roundId} missing window-open timing snapshot`);
  expect(timing.sampleRate === 2 && timing.sampled === true, `${round.roundId} timing sample metadata ${JSON.stringify({ sampleRate: timing.sampleRate, sampled: timing.sampled })}`);
  return { posts: snap.posts, lease: snap.lease };
}

async function runWindowBelowThresholdStaleActive(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);
  await seedWindow(group, { state: "2", active: "1", searchComplete: "1" });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-below-threshold-stale-active-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window",
      fakeSize: WINDOW_BELOW_THRESHOLD_FAKE_SIZE
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  const bits = await stageBits(group, round);
  for (const id of ["prune_admit", "lease_acquire", "index_size_check", "finally_release", "bg_plan"]) {
    expect(bits.has(id), `${round.roundId} missing ${id}`);
  }
  expect(!bits.has("candidate_page") && !bits.has("delete_batch"), `${round.roundId} pruned a below-threshold stale-active database`);
  const counts = await leaseOpCounts(round);
  expect(counts.acquire === 1 && counts.refresh === 0 && counts.release === 1, `${round.roundId} stale-active lease lifecycle ${JSON.stringify(counts)}`);
  expect(!hasSql(round, "DELETE FROM POSTS WHERE"), `${round.roundId} deleted posts below threshold`);
  const snap = await snapshot(group);
  expect(snap.lease === null, `${round.roundId} lease present after stale-active cleanup`);
  expect(snap.pruneActive === false, `${round.roundId} stale active flag was not cleared`);
  return { active: snap.pruneActive };
}

async function runWindowState2Prune(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);

  await seedWindow(group, { candidates: 150, state: "2", searchComplete: "1" });
  const full = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-state2-prune-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window",
      fakeSize: WINDOW_PRUNE_FAKE_SIZE
    })
  );
  assertDispatchAndReceipt(full, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  const fullBits = await stageBits(group, full);
  for (const id of ["prune_admit", "lease_acquire", "index_size_check", "candidate_page", "reserve", "delete_batch", "finally_release", "bg_plan"]) {
    expect(fullBits.has(id), `${full.roundId} missing ${id}`);
  }
  for (const id of ["lease_contended", "release_delayed", "release_failed", "postlease_snapshot", "refresh_before_prune"]) {
    expect(!fullBits.has(id), `${full.roundId} unexpectedly has ${id}`);
  }
  const fullCounts = await leaseOpCounts(full);
  expect(fullCounts.acquire === 1, `${full.roundId} acquire ${fullCounts.acquire} != 1`);
  expect(fullCounts.refresh >= 2, `${full.roundId} refresh ${fullCounts.refresh} < 2 for 2 batches`);
  expect(fullCounts.release === 1, `${full.roundId} release ${fullCounts.release} != 1`);
  const cleanupIdx = opsMatching(full, "LAST_CLEANUP_AT")[0];
  const acquireIdx = opsMatching(full, "WHERE SYNC_STATE.VALUE = ''")[0];
  expect(cleanupIdx && acquireIdx && acquireIdx.index > cleanupIdx.index, `${full.roundId} lease acquired before cleanup`);
  const fullRelease = releaseBatch(full);
  expect(fullRelease, `${full.roundId} missing raw-batch release`);
  expect(releaseActiveValue(fullRelease) !== null, `${full.roundId} release did not write a final active flag`);
  let fullSnap = await snapshot(group);
  expect(fullSnap.lease === null, `${full.roundId} lease present after release`);
  expect(fullSnap.posts === 1, `${full.roundId} posts ${fullSnap.posts} != 1 after pruning 150`);
  expect(fullSnap.deletedToday === 150, `${full.roundId} deletedToday ${fullSnap.deletedToday} != 150`);
  expect(releaseActiveValue(fullRelease) === (fullSnap.pruneActive ? "1" : "0"), `${full.roundId} release active != final active`);

  await seedWindow(group, { candidates: 150, state: "2", searchComplete: "1" });
  const midnight = recordRound(
    ctx,
    await runRound(group, {
      roundId: `window-state2-midnight-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window-then-midnight",
      fakeSize: WINDOW_PRUNE_FAKE_SIZE
    })
  );
  assertDispatchAndReceipt(midnight, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  const midnightCounts = await leaseOpCounts(midnight);
  expect(midnightCounts.acquire === 1, `${midnight.roundId} acquire ${midnightCounts.acquire} != 1`);
  expect(midnightCounts.refresh === 1, `${midnight.roundId} refresh ${midnightCounts.refresh} != 1 after 00:00`);
  expect(midnightCounts.release === 1, `${midnight.roundId} release ${midnightCounts.release} != 1`);
  const deleteBatches = opsMatching(midnight, "DELETE FROM POSTS WHERE").filter(({ op }) => op.op === "batch");
  expect(deleteBatches.length === 1, `${midnight.roundId} delete batches ${deleteBatches.length} != 1 after 00:00`);
  const midnightRelease = releaseBatch(midnight);
  expect(midnightRelease && releaseActiveValue(midnightRelease) === "1", `${midnight.roundId} release did not persist active=1`);
  const midnightSnap = await snapshot(group);
  expect(midnightSnap.lease === null, `${midnight.roundId} lease present after release`);
  expect(midnightSnap.posts === 51, `${midnight.roundId} posts ${midnightSnap.posts} != 51 (100 deleted, one new)`);
  expect(midnightSnap.deletedToday === 100, `${midnight.roundId} deletedToday ${midnightSnap.deletedToday} != 100`);
  expect(midnightSnap.pruneActive === true, `${midnight.roundId} final active flag not true`);

  return { fullPosts: fullSnap.posts, midnightPosts: midnightSnap.posts };
}

async function runLeaseContended(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);
  const leaseToken = `qa-held-lease-${RUN_STAMP}`;
  await seedWindow(group, {
    state: "2",
    searchComplete: "1",
    leaseHeld: "1",
    leaseToken,
    leaseUpdatedAt: utcIsoAt(23, 35)
  });
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `lease-contended-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      randomValue: 0,
      clockMode: "window",
      fakeSize: WINDOW_PRUNE_FAKE_SIZE,
      skipLeasePostCheck: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  const bits = await stageBits(group, round);
  for (const id of ["prune_admit", "lease_acquire", "lease_contended", "bg_plan"]) {
    expect(bits.has(id), `${round.roundId} missing ${id}`);
  }
  for (const id of ["index_size_check", "finally_release", "backfill_page", "orphan_tri"]) {
    expect(!bits.has(id), `${round.roundId} ran ${id} after lease contention`);
  }
  const counts = await leaseOpCounts(round);
  expect(counts.acquire === 1, `${round.roundId} acquire ${counts.acquire} != 1`);
  expect(counts.refresh === 0 && counts.release === 0, `${round.roundId} touched the held lease: ${JSON.stringify(counts)}`);
  expect(!hasSql(round, "DELETE FROM POSTS WHERE"), `${round.roundId} pruned without the lease`);
  const snap = await snapshot(group);
  expect(snap.lease === leaseToken, `${round.roundId} pre-held lease changed: ${truncate(snap.lease)}`);
  expect(snap.posts === 1, `${round.roundId} sync did not insert: posts ${snap.posts}`);
  return { leaseToken, posts: snap.posts };
}

async function runMergedPreflightFailure(ctx) {
  const group = await getGroup("v3-window", WINDOW_GROUP_VARS);

  await seedWindow(group, { state: "2", searchComplete: "1" });
  const before = await snapshot(group);
  const fallback = recordRound(
    ctx,
    await runRound(group, {
      roundId: `preflight-fallback-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      fail: "preflight-once",
      log: true,
      randomValue: 0,
      clockMode: "outside"
    })
  );
  assertDispatchAndReceipt(fallback, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v3" });
  expect(
    fallback.receipt.d1Faults && fallback.receipt.d1Faults.matched === 1 && fallback.receipt.d1Faults.injected === 1,
    `${fallback.roundId} preflight fault ${JSON.stringify(fallback.receipt.d1Faults)}`
  );
  const failedBatch = fallback.receipt.d1Ops.find(
    (op) => op.op === "batch" && op.error && d1Sqls(op).some((sql) => sql.includes("AS INDEX_VALUE"))
  );
  expect(failedBatch, `${fallback.roundId} merged preflight batch did not fail`);
  expect(hasSql(fallback, "AS INDEX_VALUE"), `${fallback.roundId} missing fallback readCronState`);
  expect(
    fallback.receipt.d1Ops.some((op) => op.op === "first" && d1Sqls(op).some((sql) => sql.includes("AS INDEX_VALUE"))),
    `${fallback.roundId} fallback did not use a separate state read`
  );
  expect(
    fallback.receipt.d1Ops.some((op) => op.op === "all" && d1Sqls(op).some((sql) => sql.includes("FROM APP_SETTINGS WHERE KEY IN"))),
    `${fallback.roundId} fallback did not use a separate settings read`
  );
  expect(
    fallback.receipt.d1Ops.some((op) => op.op === "run" && d1Sqls(op).some((sql) => sql.startsWith("SELECT 1"))),
    `${fallback.roundId} fallback did not use a separate size probe`
  );
  expect(hasCleanupGateRead(fallback), `${fallback.roundId} fallback did not read the cleanup gate`);
  expect(fallback.rssRequests.length === 1, `${fallback.roundId} sync did not continue after the fallback`);
  expect(!hasSql(fallback, "DELETE FROM POSTS WHERE"), `${fallback.roundId} pruned in the fallback round`);
  expect(hasSql(fallback, "INSERT OR IGNORE INTO POSTS"), `${fallback.roundId} fallback round wrote no post`);
  const afterFallback = await snapshot(group);
  expect(afterFallback.posts === before.posts + 1, `${fallback.roundId} posts ${afterFallback.posts} != ${before.posts + 1}`);
  expect(afterFallback.lease === null, `${fallback.roundId} fallback round took a lease`);

  await seedWindow(group, { state: "2", searchComplete: "1" });
  const beforeEnd = await snapshot(group);
  const ended = recordRound(
    ctx,
    await runRound(group, {
      roundId: `preflight-fallback-fail-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      fail: "preflight-fallback-once",
      log: true,
      randomValue: 0,
      clockMode: "outside"
    })
  );
  assertDispatchAndReceipt(ended, { drawCalls: 1, cut: "D", path: "failed", role: "sync", tag: "inline-v3" });
  expect(
    ended.receipt.d1Faults && ended.receipt.d1Faults.matched === 2 && ended.receipt.d1Faults.injected === 2,
    `${ended.roundId} fallback-fail faults ${JSON.stringify(ended.receipt.d1Faults)}`
  );
  expect(ended.rssRequests.length === 0, `${ended.roundId} sync ran after the fallback failed`);
  for (const needle of ["INSERT OR IGNORE INTO POSTS", "DELETE FROM RSS_FETCH_ATTEMPTS", "LAST_CRON_TIMING"]) {
    expect(!hasSql(ended, needle), `${ended.roundId} wrote ${needle} after the fallback failed`);
  }
  const afterEnd = await snapshot(group);
  expect(afterEnd.posts === beforeEnd.posts, `${ended.roundId} post count changed ${beforeEnd.posts} -> ${afterEnd.posts}`);
  return { posts: afterFallback.posts };
}

function beginAndDispatch(group, roundId, beginParams) {
  const waiter = registerReceiptWaiter(roundId);
  return (async () => {
    let begin;
    try {
      begin = await control(group, "/__qa/begin", { round: roundId, ...beginParams });
    } catch (error) {
      discardReceiptWaiter(roundId);
      throw error;
    }
    if (begin.status !== 200) {
      discardReceiptWaiter(roundId);
      throw new Error(`begin failed for ${roundId}: HTTP ${begin.status} ${truncate(begin.text)}`);
    }
    let resolved = false;
    const dispatch = group.worker
      .fetch(`http://${WORKER_NAME}/__scheduled?cron=${encodeURIComponent(SYNC_CRON)}`)
      .then(async (response) => {
        const text = await response.text();
        resolved = true;
        return { status: response.status, text, resolvedAt: Date.now() };
      });
    return { roundId, begin: begin.body, dispatch, waiter, isResolved: () => resolved };
  })();
}

async function settleOverlapRound(open) {
  const [receipt, dispatch] = await Promise.all([
    settle(withTimeout(open.waiter, ROUND_TIMEOUT_MS * 2, `${open.roundId} receipt`)),
    settle(withTimeout(open.dispatch, ROUND_TIMEOUT_MS * 2, `${open.roundId} dispatch`))
  ]);
  expect(receipt.ok, `${open.roundId} receipt failed: ${receipt.ok ? "" : messageOf(receipt.error)}`);
  expect(dispatch.ok, `${open.roundId} dispatch failed: ${dispatch.ok ? "" : messageOf(dispatch.error)}`);
  return { receipt: receipt.value.receipt, ackAt: receipt.value.ackAt, dispatch: dispatch.value };
}

function postsBatchChanges(receipt) {
  const values = [];
  for (const op of receipt.d1Ops) {
    for (const statement of op.statements ?? []) {
      if (normalizeSql(statement.sql).startsWith("INSERT OR IGNORE INTO POSTS")) values.push(statement.changes);
    }
  }
  return values;
}

async function runOverlapCrossMinute(ctx) {
  const group = await getGroup("v3-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  const guid = `qa-overlap-${RUN_STAMP}`;
  await waitFor(() => {
    const second = Math.floor((Date.now() % 60000) / 1000);
    return second >= 50 && second <= 54;
  }, "overlap minute alignment", 90000);
  await seedDefault(group, { resetCursor: true });
  await clearGate(group);
  const before = await snapshot(group);

  const roundAId = `overlap-a-${RUN_STAMP}`;
  setFixtureRound(roundAId, `fixed:${guid}`);
  const a = await beginAndDispatch(group, roundAId, { cut: "D", log: "1", random: "0" });
  const tickA = await waitFor(async () => {
    const snap = await snapshot(group);
    return snap.inlineTickMinute && /^\d+$/.test(snap.inlineTickMinute) ? snap.inlineTickMinute : null;
  }, "round A gate claim");
  expect(!a.isResolved(), "round A finished before the minute rolled over; overlap not exercised");
  await waitFor(() => minuteKeyOf(Date.now()) !== tickA, "UTC minute rollover", 90000);
  expect(!a.isResolved(), "round A finished before round B was dispatched; overlap not exercised");

  const roundBId = `overlap-b-${RUN_STAMP}`;
  setFixtureRound(roundBId, `fixed:${guid}`);
  const b = await beginAndDispatch(group, roundBId, { cut: "D", log: "1", random: "0" });
  const tickB = await waitFor(async () => {
    const snap = await snapshot(group);
    const value = snap.inlineTickMinute;
    return value && value !== tickA ? value : null;
  }, "round B gate claim in the next minute");
  expect(tickB !== tickA, `round B claimed the same gate minute ${tickB}`);

  const [aResult, bResult] = await Promise.all([settleOverlapRound(a), settleOverlapRound(b)]);
  const aChanges = postsBatchChanges(aResult.receipt);
  const bChanges = postsBatchChanges(bResult.receipt);
  const insertedTotal = [...aChanges, ...bChanges].reduce((sum, value) => sum + (value ?? 0), 0);
  expect(insertedTotal === 1, `overlap inserted ${insertedTotal} posts, expected exactly 1`);
  expect([...aChanges, ...bChanges].filter((value) => value === 1).length === 1, `overlap inserted batch changes ${JSON.stringify([...aChanges, ...bChanges])}`);
  for (const [label, result] of [["A", aResult], ["B", bResult]]) {
    expect(result.receipt && result.receipt.handlerError === null, `overlap ${label} handlerError ${result.receipt && result.receipt.handlerError}`);
    expect(result.receipt && result.receipt.drained === true, `overlap ${label} waitUntil drain incomplete`);
    expect(result.dispatch.status === 200, `overlap ${label} dispatch HTTP ${result.dispatch.status}`);
  }
  const after = await snapshot(group);
  expect(after.posts === before.posts + 1, `overlap posts ${after.posts} != ${before.posts + 1}`);
  expect(after.pushLogs === before.pushLogs, `overlap wrote push logs: ${after.pushLogs} != ${before.pushLogs}`);
  expect(after.searchComplete === 1, `overlap searchComplete ${after.searchComplete} != 1`);
  expect(after.lease === null, "overlap left a lease behind");
  expect(after.notificationCursor.postId === String(after.maxPostId + 1), `overlap cursor ${after.notificationCursor.postId} != ${after.maxPostId + 1}`);
  expect(fixture.duplicates.length === 0, `overlap produced duplicate receipts: ${fixture.duplicates.join(",")}`);

  for (const [open, result, tick] of [[a, aResult, tickA], [b, bResult, tickB]]) {
    recordRound(ctx, {
      roundId: open.roundId,
      cron: SYNC_CRON,
      off: false,
      queueObservation: false,
      queueBinding: false,
      cut: "D",
      probe: false,
      randomValue: 0,
      clockMode: null,
      clock: null,
      fakeSize: null,
      duplicateStatus: null,
      providerFail: false,
      fail: null,
      log: true,
      fixtureMode: `fixed:${guid}`,
      begin: open.begin,
      clearGate: null,
      dispatchCallAt: Date.now(),
      receipt: result.receipt,
      receiptAckAt: result.ackAt,
      receiptError: null,
      dispatch: result.dispatch,
      dispatchError: null,
      rssRequests: rssRequestsFor(open.roundId),
      overlapTick: tick
    });
  }
  return { tickA, tickB, posts: after.posts, cursor: after.notificationCursor.postId };
}

const V3_503_STAGES = {
  ids: stageIds([...V3_PRE_FLOW, "wait_first", "fetch_first", "body_decode", "fetch_503", "wait_retry", "fetch_retry"]),
  last: "fetch_503"
};

const V3_PROBE_CUTS = [
  "C2_fetch_decode",
  "C2_split",
  "C2_guid_extract",
  "C2_feed_dedupe",
  "C2_existing_query",
  "C2",
  "C"
];

function assertProbeTimingShape(cut, timings, allowAbsent = false) {
  expect(timings && typeof timings === "object", `probe ${cut} missing timings`);
  const zero = (field) => {
    const value = timings[field];
    // The failure result omits the v3-only optional timing fields entirely
    // (safeSyncRss catch shape); absence is "not executed", not a zero value.
    if (allowAbsent && value === undefined) return;
    expect(value === 0, `probe ${cut} ${field} ${value} != 0`);
  };
  zero("insertNewCount");
  zero("insertExistingCount");
  zero("prepareInsertMs");
  zero("insertBindRunMs");
  zero("insertLoopMs");
  zero("insertPostsMs");
  zero("writeSyncStateMs");
  zero("guidMismatchCount");
  zero("indexFailureCount");
  if (cut === "C2_fetch_decode") {
    zero("parseItemCount");
    zero("guidExtractCount");
    zero("fullParseCount");
    zero("parseItemsMs");
    return;
  }
  expect(timings.parseItemCount === 1, `probe ${cut} parseItemCount ${timings.parseItemCount} != 1`);
  if (cut === "C2_split") {
    zero("guidExtractCount");
    zero("fullParseCount");
    zero("parseItemsMs");
    return;
  }
  expect(timings.guidExtractCount === 1, `probe ${cut} guidExtractCount ${timings.guidExtractCount} != 1`);
  if (cut === "C2_guid_extract" || cut === "C2_feed_dedupe" || cut === "C2_existing_query" || cut === "C2") {
    zero("fullParseCount");
    return;
  }
  expect(timings.fullParseCount === 1, `probe ${cut} fullParseCount ${timings.fullParseCount} != 1`);
}

async function runV3SyntheticProbe(ctx) {
  const group = await getGroup("v3-probe", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "3" });
  const emptied = await control(group, "/__qa/seed", { mode: "empty" });
  expect(emptied.status === 200, `v3-probe seed empty failed: HTTP ${emptied.status} ${truncate(emptied.text)}`);
  await seedDefault(group);
  const results = [];
  for (const cut of V3_PROBE_CUTS) {
    const roundId = `v3-probe-${cut}-${RUN_STAMP}`;
    const probe = await probeSync(group, { roundId, fixtureMode: "ok", maxNewPosts: 1, cut });
    const body = probe.body;
    expect(body && body.ok === true, `probe ${cut} not ok: ${truncate(JSON.stringify(body))}`);
    expect(body.inserted === 0, `probe ${cut} inserted ${body.inserted}`);
    expect(Array.isArray(body.insertedPosts) && body.insertedPosts.length === 0, `probe ${cut} insertedPosts not empty`);
    expect(body.firstSync === false, `probe ${cut} firstSync ${body.firstSync}`);
    expect(body.abcdCut === cut, `probe ${cut} abcdCut ${body.abcdCut}`);
    expect(typeof body.strategy === "string" && body.strategy.length > 0, `probe ${cut} missing strategy`);
    const keys = Object.keys(body).sort();
    expect(
      JSON.stringify(keys) === JSON.stringify(["abcdCut", "cpu", "firstSync", "inserted", "insertedPosts", "ok", "strategy", "timings"]),
      `probe ${cut} synthetic shape ${JSON.stringify(keys)}`
    );
    assertProbeTimingShape(cut, body.timings);
    results.push({ cut, keys });
  }

  // A failed fetch never fabricates the synthetic success: no abcdCut/strategy
  // and every timing stays zero.
  const failProbe = await probeSync(group, {
    roundId: `v3-probe-fail-${RUN_STAMP}`,
    fixtureMode: "503-always",
    maxNewPosts: 1,
    cut: "C"
  });
  const failBody = failProbe.body;
  expect(failBody && failBody.ok === false, `probe failure not ok:false: ${truncate(JSON.stringify(failBody))}`);
  expect(failBody.inserted === 0, `probe failure inserted ${failBody.inserted}`);
  expect(Array.isArray(failBody.insertedPosts) && failBody.insertedPosts.length === 0, "probe failure insertedPosts not empty");
  expect(!Object.prototype.hasOwnProperty.call(failBody, "abcdCut"), "probe failure must not carry abcdCut");
  expect(!Object.prototype.hasOwnProperty.call(failBody, "strategy"), "probe failure must not carry a strategy");
  assertProbeTimingShape("C2_fetch_decode", failBody.timings, true);
  expect(failProbe.rssRequests.length === 2, `probe failure expected 2 RSS attempts, got ${failProbe.rssRequests.length}`);

  // Round-level failure: no business writes, no attempt diagnostic, real lease release.
  const failRound = recordRound(
    ctx,
    await runRound(group, {
      roundId: `v3-probe-503-${RUN_STAMP}`,
      cut: "C2_fetch_decode",
      fixtureMode: "503-always",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(failRound, { drawCalls: 1, cut: "C2_fetch_decode", path: "failed", role: "sync", tag: "inline-v3" });
  await assertStageAttrs(group, failRound, V3_503_STAGES);
  assertNoBusinessWrites(failRound);
  expect(!hasSql(failRound, "RSS_FETCH_ATTEMPTS"), `${failRound.roundId} wrote an attempt diagnostic`);
  expect(!hasSql(failRound, "LAST_SYNC_ERROR"), `${failRound.roundId} wrote the outer failure state`);
  expect(failRound.rssRequests.length === 2, `${failRound.roundId} expected 2 RSS attempts, got ${failRound.rssRequests.length}`);
  return { results, failureRssRequests: failRound.rssRequests.length };
}

async function postCount(group) {
  return (await snapshot(group)).posts;
}

async function runV1Baseline(ctx) {
  const v1 = await getGroup("v1", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "1" });
  const v2 = await getGroup("v2-matrix", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  const comparisons = [];
  for (const cut of ["A", "B", "C", "D"]) {
    await seedDefault(v1);
    await seedDefault(v2);
    const left = recordRound(
      ctx,
      await runRound(v1, {
        roundId: `v1-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        log: true,
        clearGateBefore: true,
        randomValue: 0
      })
    );
    const right = recordRound(
      ctx,
      await runRound(v2, {
        roundId: `v2-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        log: true,
        clearGateBefore: true,
        randomValue: 0
      })
    );
    assertDispatchAndReceipt(left, { drawCalls: 1, cut, path: cut, role: "sync", tag: "inline-v1" });
    assertDispatchAndReceipt(right, { drawCalls: 1, cut, path: cut, role: "sync", tag: "inline-v2" });
    assertStructuralAnchor(cut, left);
    assertStructuralAnchor(cut, right);
    const comparison = compareD1Ops(left.receipt.d1Ops, right.receipt.d1Ops);
    expect(
      comparison.equal,
      `v1/v2 ${cut} normalized d1Ops differ: ${truncate(JSON.stringify(comparison.firstDiff), 800)}`
    );
    expect(!comparison.timingSamplingDifference, `v1/v2 ${cut} timing sampling differs`);
    if (cut === "D") {
      expect(comparison.v1TimingWrite && comparison.v2TimingWrite, "D timing-hit round did not write timing on both sides");
    } else {
      expect(!comparison.v1TimingWrite && !comparison.v2TimingWrite, `v1/v2 ${cut} unexpectedly wrote timing`);
    }
    const leftSnapshot = await snapshot(v1);
    const rightSnapshot = await snapshot(v2);
    expect(
      JSON.stringify(leftSnapshot.notificationCursor) === JSON.stringify(rightSnapshot.notificationCursor),
      `v1/v2 ${cut} notification cursor differs: ${JSON.stringify(leftSnapshot.notificationCursor)} vs ${JSON.stringify(rightSnapshot.notificationCursor)}`
    );
    expect(leftSnapshot.pushLogs === rightSnapshot.pushLogs, `v1/v2 ${cut} pushLogs differ: ${leftSnapshot.pushLogs} vs ${rightSnapshot.pushLogs}`);
    comparisons.push({ cut, ...comparison });
  }

  await seedDefault(v1);
  await seedDefault(v2);
  const timingMissLeft = recordRound(
    ctx,
    await runRound(v1, {
      roundId: `v1-D-timing-miss-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true,
      randomValue: 1,
      scheduledTime: 51 * 60 * 1000
    })
  );
  const timingMissRight = recordRound(
    ctx,
    await runRound(v2, {
      roundId: `v2-D-timing-miss-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true,
      randomValue: 1,
      scheduledTime: 51 * 60 * 1000
    })
  );
  assertDispatchAndReceipt(timingMissLeft, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v1" });
  assertDispatchAndReceipt(timingMissRight, { drawCalls: 1, cut: "D", path: "D", role: "sync", tag: "inline-v2" });
  assertStructuralAnchor("D", timingMissLeft);
  assertStructuralAnchor("D", timingMissRight);
  const timingMissComparison = compareD1Ops(timingMissLeft.receipt.d1Ops, timingMissRight.receipt.d1Ops);
  expect(
    timingMissComparison.equal,
    `v1/v2 D timing-miss normalized d1Ops differ: ${truncate(JSON.stringify(timingMissComparison.firstDiff), 800)}`
  );
  expect(!timingMissComparison.v1TimingWrite && !timingMissComparison.v2TimingWrite, "timing-miss D unexpectedly wrote timing");
  comparisons.push({ cut: "D-timing-miss", ...timingMissComparison });
  return { comparisons };
}

async function runC2CMatrix(ctx) {
  const group = await getGroup("v2-matrix", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  const results = [];

  for (const cut of ["C2", "C"]) {
    await seedDefault(group);
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `c2c-new-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        log: true,
        clearGateBefore: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync" });
    assertNoBusinessWrites(round);
    expect(round.rssRequests.length === 1, `${round.roundId} expected 1 RSS request, got ${round.rssRequests.length}`);
    results.push({ case: "new", cut, roundId: round.roundId });
  }

  const fixedGuid = `qa-c2c-existing-${RUN_STAMP}`;
  await seedDefault(group);
  const insertRound = recordRound(
    ctx,
    await runRound(group, {
      roundId: `c2c-existing-insert-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: `fixed:${fixedGuid}`,
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(insertRound, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  expect(insertRound.receipt.snapshot.posts >= 1, `${insertRound.roundId} did not insert the fixed post`);
  const insertedIndex = await indexStatus(group, [fixedGuid]);
  expect(insertedIndex.length === 1, `fixed GUID ${fixedGuid} was not inserted`);
  expect(insertedIndex[0].hasTri === 1 && insertedIndex[0].hasBi === 1, `fixed GUID ${fixedGuid} is not indexed`);

  for (const cut of ["C2", "C"]) {
    await seedDefault(group);
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `c2c-existing-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: `fixed:${fixedGuid}`,
        log: true,
        clearGateBefore: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync" });
    assertNoBusinessWrites(round);
    expect(round.rssRequests.length === 1, `${round.roundId} expected 1 RSS request, got ${round.rssRequests.length}`);
    results.push({ case: "existing", cut, roundId: round.roundId });
  }

  for (const [caseName, mode] of [
    ["duplicate", "duplicate"],
    ["fallback", "fallback"]
  ]) {
    for (const cut of ["C2", "C"]) {
      await seedDefault(group);
      const round = recordRound(
        ctx,
        await runRound(group, {
          roundId: `c2c-${caseName}-${cut}-${RUN_STAMP}`,
          cut,
          fixtureMode: mode,
          log: true,
          clearGateBefore: true
        })
      );
      assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync" });
      assertNoBusinessWrites(round);
      expect(round.rssRequests.length === 1, `${round.roundId} expected 1 RSS request, got ${round.rssRequests.length}`);
      results.push({ case: caseName, cut, roundId: round.roundId });
    }
  }

  for (const [caseName, mode, expectedStatuses] of [
    ["503-then-200", "503-then-200", [503, 200]],
    ["503-always", "503-always", [503, 503]]
  ]) {
    for (const cut of ["C2", "C"]) {
      await seedDefault(group);
      const round = recordRound(
        ctx,
        await runRound(group, {
          roundId: `c2c-${caseName}-${cut}-${RUN_STAMP}`,
          cut,
          fixtureMode: mode,
          log: true,
          clearGateBefore: true
        })
      );
      const expectedPath = caseName === "503-always" ? "failed" : cut;
      assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: expectedPath, role: "sync" });
      assertNoBusinessWrites(round);
      const statuses = round.rssRequests.map((request) => request.status);
      expect(
        JSON.stringify(statuses) === JSON.stringify(expectedStatuses),
        `${round.roundId} RSS statuses ${JSON.stringify(statuses)} != ${JSON.stringify(expectedStatuses)}`
      );
      results.push({ case: caseName, cut, roundId: round.roundId, statuses });
    }
  }

  for (const cut of ["C2", "C"]) {
    await seedDefault(group);
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `c2c-dedupe-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        fail: "dedupe-once",
        log: true,
        clearGateBefore: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: "failed", role: "sync" });
    assertNoBusinessWrites(round);
    expect(
      round.receipt.d1Faults.matched === 1 && round.receipt.d1Faults.injected === 1,
      `${round.roundId} dedupe fault counts ${JSON.stringify(round.receipt.d1Faults)}`
    );
    results.push({ case: "dedupe-once", cut, roundId: round.roundId });
  }

  const probeC2 = await probeSync(group, {
    roundId: `probe-two-new-C2-${RUN_STAMP}`,
    fixtureMode: "two-new",
    maxNewPosts: 1,
    cut: "C2"
  });
  expect(probeC2.body.ok === true, `C2 cap probe failed: ${truncate(JSON.stringify(probeC2.body), 400)}`);
  expect(probeC2.body.abcdCut === "C2", `C2 cap probe abcdCut ${probeC2.body.abcdCut}`);
  expect(probeC2.body.inserted === 0, `C2 cap probe inserted ${probeC2.body.inserted}`);
  expect(probeC2.body.timings && probeC2.body.timings.fullParseCount === 0, `C2 cap fullParseCount ${probeC2.body.timings && probeC2.body.timings.fullParseCount}`);

  const probeC = await probeSync(group, {
    roundId: `probe-two-new-C-${RUN_STAMP}`,
    fixtureMode: "two-new",
    maxNewPosts: 1,
    cut: "C"
  });
  expect(probeC.body.ok === true, `C cap probe failed: ${truncate(JSON.stringify(probeC.body), 400)}`);
  expect(probeC.body.abcdCut === "C", `C cap probe abcdCut ${probeC.body.abcdCut}`);
  expect(probeC.body.inserted === 0, `C cap probe inserted ${probeC.body.inserted}`);
  expect(probeC.body.timings && probeC.body.timings.fullParseCount === 1, `C cap fullParseCount ${probeC.body.timings && probeC.body.timings.fullParseCount}`);

  const fallbackC2 = await probeSync(group, {
    roundId: `probe-fallback-C2-${RUN_STAMP}`,
    fixtureMode: "fallback",
    maxNewPosts: 1,
    cut: "C2"
  });
  const fallbackC = await probeSync(group, {
    roundId: `probe-fallback-C-${RUN_STAMP}`,
    fixtureMode: "fallback",
    maxNewPosts: 1,
    cut: "C"
  });
  expect(fallbackC2.body.ok === true && fallbackC.body.ok === true, "fallback cap probes failed");
  expect(fallbackC2.body.timings && fallbackC2.body.timings.fullParseCount > 0, "fallback C2 fullParseCount must be > 0");
  expect(fallbackC.body.timings && fallbackC.body.timings.fullParseCount > 0, "fallback C fullParseCount must be > 0");

  results.push({
    case: "cap-probe",
    c2: { fullParseCount: probeC2.body.timings && probeC2.body.timings.fullParseCount, inserted: probeC2.body.inserted },
    c: { fullParseCount: probeC.body.timings && probeC.body.timings.fullParseCount, inserted: probeC.body.inserted },
    fallbackC2: fallbackC2.body.timings && fallbackC2.body.timings.fullParseCount,
    fallbackC: fallbackC.body.timings && fallbackC.body.timings.fullParseCount
  });
  return { results };
}

async function runDMatrix(ctx) {
  const group = await getGroup("v2-matrix", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  const results = [];

  await seedDefault(group);
  const beforeD = await postCount(group);
  const dNew = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-new-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(dNew, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  expect(dNew.receipt.snapshot.posts === beforeD + 1, `D new posts ${dNew.receipt.snapshot.posts} != ${beforeD + 1}`);
  expect(hasSql(dNew, "UPDATE SEARCH_INDEX_STATE SET COMPLETE = 0"), "D new missing complete=0 pre-mark");
  expect(hasSql(dNew, "INSERT INTO POSTS_SEARCH_TRIGRAM"), "D new missing FTS batch");
  expect(hasSql(dNew, "SET COMPLETE = 1"), "D new missing complete=1 restore");
  expect(dNew.receipt.d1Faults.matched === 0 && dNew.receipt.d1Faults.injected === 0, "D new unexpected faults");
  expect(dNew.receipt.snapshot.searchIndex && dNew.receipt.snapshot.searchIndex.complete === 1, "D new complete != 1");
  const dNewGuid = `qa-${dNew.roundId}`;
  const dNewIndex = await indexStatus(group, [dNewGuid]);
  expect(dNewIndex.length === 1, `D new GUID ${dNewGuid} not found`);
  expect(dNewIndex[0].hasTri === 1 && dNewIndex[0].hasBi === 1, `D new GUID ${dNewGuid} not indexed`);
  results.push({ case: "new-D", roundId: dNew.roundId, guid: dNewGuid });

  await seedDefault(group);
  const beforeDNoFts = await postCount(group);
  const dNoFts = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-nofts-${RUN_STAMP}`,
      cut: "D_no_fts",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(dNoFts, { drawCalls: 1, cut: "D_no_fts", path: "D_no_fts", role: "sync" });
  expect(dNoFts.receipt.snapshot.posts === beforeDNoFts + 1, `D_no_fts new posts ${dNoFts.receipt.snapshot.posts} != ${beforeDNoFts + 1}`);
  expect(!hasSql(dNoFts, "UPDATE SEARCH_INDEX_STATE"), "D_no_fts unexpectedly wrote search index state");
  expect(!hasSql(dNoFts, "INSERT INTO POSTS_SEARCH"), "D_no_fts unexpectedly wrote FTS rows");
  expect(dNoFts.receipt.d1Faults.matched === 0 && dNoFts.receipt.d1Faults.injected === 0, "D_no_fts unexpected faults");
  expect(dNoFts.receipt.snapshot.searchIndex && dNoFts.receipt.snapshot.searchIndex.complete === 1, "D_no_fts complete != 1");
  const dNoFtsGuid = `qa-${dNoFts.roundId}`;
  const dNoFtsIndex = await indexStatus(group, [dNoFtsGuid]);
  expect(dNoFtsIndex.length === 1, `D_no_fts GUID ${dNoFtsGuid} not found`);
  expect(dNoFtsIndex[0].hasTri === 0 && dNoFtsIndex[0].hasBi === 0, `D_no_fts GUID ${dNoFtsGuid} unexpectedly indexed`);
  results.push({ case: "new-D_no_fts", roundId: dNoFts.roundId, guid: dNoFtsGuid });

  const fixedGuid = `qa-d-existing-${RUN_STAMP}`;
  await seedDefault(group);
  const insertExisting = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-existing-insert-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: `fixed:${fixedGuid}`,
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(insertExisting, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  const fixedIndexAfterInsert = await indexStatus(group, [fixedGuid]);
  expect(fixedIndexAfterInsert.length === 1 && fixedIndexAfterInsert[0].hasTri === 1 && fixedIndexAfterInsert[0].hasBi === 1, "fixed post not indexed after insert");

  await seedDefault(group);
  const beforeExistingD = await postCount(group);
  const existingD = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-existing-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: `fixed:${fixedGuid}`,
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(existingD, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  expect(existingD.receipt.snapshot.posts === beforeExistingD, "existing D changed post count");
  expect(!hasSql(existingD, "INSERT INTO POSTS_SEARCH"), "existing D wrote FTS rows");
  expect(!hasSql(existingD, "UPDATE SEARCH_INDEX_STATE"), "existing D wrote search index state");

  await seedDefault(group);
  const beforeExistingDNoFts = await postCount(group);
  const existingDNoFts = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-nofts-existing-${RUN_STAMP}`,
      cut: "D_no_fts",
      fixtureMode: `fixed:${fixedGuid}`,
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(existingDNoFts, { drawCalls: 1, cut: "D_no_fts", path: "D_no_fts", role: "sync" });
  expect(existingDNoFts.receipt.snapshot.posts === beforeExistingDNoFts, "existing D_no_fts changed post count");
  expect(!hasSql(existingDNoFts, "INSERT INTO POSTS_SEARCH"), "existing D_no_fts wrote FTS rows");
  expect(!hasSql(existingDNoFts, "UPDATE SEARCH_INDEX_STATE"), "existing D_no_fts wrote search index state");
  results.push({ case: "existing", roundId: existingD.roundId });

  await seedFirstSync(group);
  const beforeFirstSnap = await snapshot(group);
  const beforeFirstD = await postCount(group);
  const firstD = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-first-sync-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(firstD, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  expect(firstD.receipt.snapshot.posts === beforeFirstD + 1, "first-sync D did not insert a post");
  expect(firstD.receipt.snapshot.lastSyncAt, "first-sync D missing last_sync_at");
  expect(hasNotificationCursorInit(firstD), "first-sync D missing notification cursor initialization");
  expect(!hasSql(firstD, "SUBSCRIPTIONS"), "first-sync D should skip notifications");
  const afterFirstSnap = await snapshot(group);
  expect(
    afterFirstSnap.notificationCursor.postId === String(afterFirstSnap.maxPostId + 1),
    `first-sync D cursor postId ${afterFirstSnap.notificationCursor.postId} != ${afterFirstSnap.maxPostId + 1}`
  );
  expect(afterFirstSnap.notificationCursor.subscriptionId === "0", "first-sync D cursor subscriptionId != 0");
  expect(afterFirstSnap.notificationCursor.channel === "", "first-sync D cursor channel != empty");
  expect(afterFirstSnap.pushLogs === beforeFirstSnap.pushLogs, "first-sync D wrote push_logs");

  await seedFirstSync(group);
  const beforeFirstNoFtsSnap = await snapshot(group);
  const beforeFirstDNoFts = await postCount(group);
  const firstDNoFts = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-nofts-first-sync-${RUN_STAMP}`,
      cut: "D_no_fts",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(firstDNoFts, { drawCalls: 1, cut: "D_no_fts", path: "D_no_fts", role: "sync" });
  expect(firstDNoFts.receipt.snapshot.posts === beforeFirstDNoFts + 1, "first-sync D_no_fts did not insert a post");
  expect(firstDNoFts.receipt.snapshot.lastSyncAt, "first-sync D_no_fts missing last_sync_at");
  expect(hasNotificationCursorInit(firstDNoFts), "first-sync D_no_fts missing notification cursor initialization");
  expect(!hasSql(firstDNoFts, "SUBSCRIPTIONS"), "first-sync D_no_fts should skip notifications");
  expect(!hasSql(firstDNoFts, "INSERT INTO POSTS_SEARCH"), "first-sync D_no_fts wrote FTS rows");
  const afterFirstNoFtsSnap = await snapshot(group);
  expect(
    afterFirstNoFtsSnap.notificationCursor.postId === String(afterFirstNoFtsSnap.maxPostId + 1),
    `first-sync D_no_fts cursor postId ${afterFirstNoFtsSnap.notificationCursor.postId} != ${afterFirstNoFtsSnap.maxPostId + 1}`
  );
  expect(afterFirstNoFtsSnap.notificationCursor.subscriptionId === "0", "first-sync D_no_fts cursor subscriptionId != 0");
  expect(afterFirstNoFtsSnap.notificationCursor.channel === "", "first-sync D_no_fts cursor channel != empty");
  expect(afterFirstNoFtsSnap.pushLogs === beforeFirstNoFtsSnap.pushLogs, "first-sync D_no_fts wrote push_logs");
  results.push({ case: "first-sync", roundId: firstD.roundId });

  for (const cut of ["D", "D_no_fts"]) {
    await seedDefault(group);
    const before = await postCount(group);
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `d-posts-once-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "ok",
        fail: "posts-once",
        log: true,
        clearGateBefore: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync" });
    expect(round.receipt.snapshot.posts === before, `${round.roundId} posts-once inserted a post`);
    expect(round.receipt.d1Faults.matched === 1 && round.receipt.d1Faults.injected === 1, `${round.roundId} posts-once fault counts`);
    expect(hasSql(round, "LAST_SYNC_ERROR"), `${round.roundId} missing failure state write`);
    results.push({ case: "posts-once", cut, roundId: round.roundId });
  }

  for (const cut of ["D", "D_no_fts"]) {
    await seedDefault(group);
    const before = await postCount(group);
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `d-503-${cut}-${RUN_STAMP}`,
        cut,
        fixtureMode: "503-always",
        log: true,
        clearGateBefore: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 1, cut, path: cut, role: "sync" });
    expect(round.receipt.snapshot.posts === before, `${round.roundId} 503 inserted a post`);
    expect(round.rssRequests.length === 2, `${round.roundId} expected 2 RSS attempts, got ${round.rssRequests.length}`);
    expect(hasSql(round, "LAST_SYNC_ERROR"), `${round.roundId} 503 missing failure state write`);
    results.push({ case: "503-always", cut, roundId: round.roundId });
  }

  await seedDefault(group);
  const beforeFtsOnce = await postCount(group);
  const ftsOnceD = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-fts-once-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "ok",
      fail: "fts-once",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(ftsOnceD, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  expect(ftsOnceD.receipt.snapshot.posts === beforeFtsOnce + 1, "fts-once D did not insert a post");
  expect(ftsOnceD.receipt.d1Faults.matched === 1 && ftsOnceD.receipt.d1Faults.injected === 1, "fts-once D fault counts");
  expect(ftsOnceD.receipt.snapshot.searchIndex && ftsOnceD.receipt.snapshot.searchIndex.complete === 0, "fts-once D complete != 0");
  expect(hasSql(ftsOnceD, "LAST_SEARCH_INDEX_ERROR"), "fts-once D missing last_search_index_error");
  const ftsOnceGuid = `qa-${ftsOnceD.roundId}`;
  const ftsOnceIndex = await indexStatus(group, [ftsOnceGuid]);
  expect(ftsOnceIndex.length === 1 && ftsOnceIndex[0].hasTri === 0 && ftsOnceIndex[0].hasBi === 0, "fts-once D post unexpectedly indexed");

  await seedDefault(group);
  const beforeFtsOnceNoFts = await postCount(group);
  const ftsOnceDNoFts = recordRound(
    ctx,
    await runRound(group, {
      roundId: `d-nofts-fts-once-${RUN_STAMP}`,
      cut: "D_no_fts",
      fixtureMode: "ok",
      fail: "fts-once",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(ftsOnceDNoFts, { drawCalls: 1, cut: "D_no_fts", path: "D_no_fts", role: "sync" });
  expect(ftsOnceDNoFts.receipt.snapshot.posts === beforeFtsOnceNoFts + 1, "fts-once D_no_fts did not insert a post");
  expect(ftsOnceDNoFts.receipt.d1Faults.matched === 0 && ftsOnceDNoFts.receipt.d1Faults.injected === 0, "fts-once D_no_fts fault counts");
  expect(ftsOnceDNoFts.receipt.snapshot.searchIndex && ftsOnceDNoFts.receipt.snapshot.searchIndex.complete === 1, "fts-once D_no_fts complete != 1");
  expect(!hasSql(ftsOnceDNoFts, "LAST_SEARCH_INDEX_ERROR"), "fts-once D_no_fts wrote last_search_index_error");
  const ftsOnceNoFtsGuid = `qa-${ftsOnceDNoFts.roundId}`;
  const ftsOnceNoFtsIndex = await indexStatus(group, [ftsOnceNoFtsGuid]);
  expect(ftsOnceNoFtsIndex.length === 1 && ftsOnceNoFtsIndex[0].hasTri === 0 && ftsOnceNoFtsIndex[0].hasBi === 0, "fts-once D_no_fts post unexpectedly indexed");
  results.push({ case: "fts-once", roundId: ftsOnceD.roundId, noFtsRoundId: ftsOnceDNoFts.roundId });

  return { results };
}

async function runMatrixScenarios() {
  await runScenario("v1-baseline", runV1Baseline);
  await runScenario("c2c-matrix", runC2CMatrix);
  await runScenario("d-matrix", runDMatrix);
}

async function runMatrixStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runMatrixScenarios();
}

async function runV1Stage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runScenario("v1-baseline", runV1Baseline);
}

async function runC2CStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runScenario("c2c-matrix", runC2CMatrix);
}

async function runDStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runScenario("d-matrix", runDMatrix);
}

async function runRepair(ctx) {
  const group = await getGroup("repair", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  await seedDefault(group);
  const h0 = 0;
  expect((await snapshot(group)).posts === 0, "repair initial posts != 0");

  const u1 = `repair-u1-${RUN_STAMP}`;
  const u2 = `repair-u2-${RUN_STAMP}`;
  const i1 = `repair-i1-${RUN_STAMP}`;

  const r1 = recordRound(
    ctx,
    await runRound(group, {
      roundId: `repair-r1-${RUN_STAMP}`,
      cut: "D_no_fts",
      fixtureMode: "repair-gap",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(r1, { drawCalls: 1, cut: "D_no_fts", path: "D_no_fts", role: "sync" });
  expect(r1.receipt.snapshot.posts === 2, `R1 posts ${r1.receipt.snapshot.posts} != 2`);
  let rows = await indexStatus(group, [u1, u2]);
  expect(rows.length === 2, `R1 missing U1/U2 posts: ${JSON.stringify(rows)}`);
  expect(rows.every((row) => row.hasTri === 0 && row.hasBi === 0), "R1 unexpectedly indexed U1/U2");
  expect(r1.receipt.snapshot.searchIndex && r1.receipt.snapshot.searchIndex.complete === 1, "R1 complete != 1");

  const r2 = recordRound(
    ctx,
    await runRound(group, {
      roundId: `repair-r2-${RUN_STAMP}`,
      cut: "D",
      fixtureMode: "repair-r2",
      log: true,
      clearGateBefore: true
    })
  );
  assertDispatchAndReceipt(r2, { drawCalls: 1, cut: "D", path: "D", role: "sync" });
  expect(r2.receipt.snapshot.posts === 3, `R2 posts ${r2.receipt.snapshot.posts} != 3`);
  rows = await indexStatus(group, [u1, u2, i1]);
  const byGuid = new Map(rows.map((row) => [row.guid, row]));
  expect(rows.length === 3, `R2 missing posts: ${JSON.stringify(rows)}`);
  expect(byGuid.get(u1) && byGuid.get(u1).hasTri === 0 && byGuid.get(u1).hasBi === 0, "R2 U1 unexpectedly indexed");
  expect(byGuid.get(u2) && byGuid.get(u2).hasTri === 0 && byGuid.get(u2).hasBi === 0, "R2 U2 unexpectedly indexed");
  expect(byGuid.get(i1) && byGuid.get(i1).hasTri === 1 && byGuid.get(i1).hasBi === 1, "R2 I1 not indexed");
  expect(r2.receipt.snapshot.searchIndex && r2.receipt.snapshot.searchIndex.complete === 1, "R2 complete != 1");
  const h1 = Math.max(...rows.map((row) => row.id));
  const afterR2 = await snapshot(group);
  expect(afterR2.lease === null, `R2 lease was not released before reset: ${truncate(afterR2.lease)}`);

  const username = `qa${Date.now()}`;
  const cookie = await registerTestUser(group, username);
  const beforeLan = await searchPosts(group, cookie, "蓝砂");
  const beforeShi = await searchPosts(group, cookie, "石墨桥");
  for (const [label, result] of [
    ["蓝砂", beforeLan],
    ["石墨桥", beforeShi]
  ]) {
    expect(result.status === 200, `before search ${label} HTTP ${result.status} ${truncate(result.text)}`);
    expect(result.body && Array.isArray(result.body.posts), `before search ${label} missing posts array: ${truncate(JSON.stringify(result.body))}`);
    expect(result.body && !result.body.searchError, `before search ${label} searchError: ${truncate(JSON.stringify(result.body))}`);
    const ids = result.body.posts.map((post) => post.id);
    expect(ids.every((id) => Number.isSafeInteger(id)), `before search ${label} invalid post ids: ${JSON.stringify(ids)}`);
    expect(!ids.includes(byGuid.get(u1).id) && !ids.includes(byGuid.get(u2).id), `before search ${label} returned U1/U2: ${JSON.stringify(ids)}`);
  }

  await startOffWorkerOnPersist(group);
  const pushCursor = await resetSearch(group, h1, 0);
  expect(pushCursor.changes === 1, `push cursor changes ${pushCursor.changes}`);
  expect(pushCursor.lastPostId === h1, `push cursor lastPostId ${pushCursor.lastPostId} != ${h1}`);
  expect(pushCursor.complete === 0, `push cursor complete ${pushCursor.complete} != 0`);
  rows = await indexStatus(group, [u1, u2]);
  expect(rows.length === 2, `moving cursor lost U1/U2: ${JSON.stringify(rows)}`);
  const pushByGuid = new Map(rows.map((row) => [row.guid, row]));
  expect(
    pushByGuid.get(u1)?.id === byGuid.get(u1).id && pushByGuid.get(u2)?.id === byGuid.get(u2).id,
    `moving cursor changed U1/U2 identity: ${JSON.stringify(rows)}`
  );
  expect(rows.every((row) => row.hasTri === 0 && row.hasBi === 0), "moving the cursor repaired U1/U2 unexpectedly");
  const reset = await resetSearch(group, h0, 0);
  expect(reset.changes === 1, `reset cursor changes ${reset.changes}`);
  expect(reset.lastPostId === h0, `reset cursor lastPostId ${reset.lastPostId} != ${h0}`);
  expect(reset.complete === 0, `reset cursor complete ${reset.complete} != 0`);
  const offRounds = [];
  let complete = (await snapshot(group)).searchComplete;
  for (let index = 1; index <= 3 && complete !== 1; index += 1) {
    await clearGate(group);
    const round = recordRound(
      ctx,
      await runRound(group, {
        roundId: `repair-off-${index}-${RUN_STAMP}`,
        off: true,
        fixtureMode: "repair-r2",
        log: true
      })
    );
    assertDispatchAndReceipt(round, { drawCalls: 0, spanEmpty: true, role: "sync" });
    complete = round.receipt.snapshot.searchIndex.complete;
    offRounds.push({
      roundId: round.roundId,
      complete,
      lastPostId: round.receipt.snapshot.searchIndex.lastPostId
    });
  }
  expect(complete === 1, `repair did not reach complete=1 within 3 off rounds: ${JSON.stringify(offRounds)}`);

  const finalRows = await indexStatus(group, [u1, u2, i1]);
  expect(finalRows.length === 3, `final index-status missing posts: ${JSON.stringify(finalRows)}`);
  const finalByGuid = new Map(finalRows.map((row) => [row.guid, row]));
  expect(
    finalByGuid.get(u1)?.id === byGuid.get(u1).id &&
      finalByGuid.get(u2)?.id === byGuid.get(u2).id &&
      finalByGuid.get(i1)?.id === byGuid.get(i1).id,
    `final (id,guid) mapping changed: ${JSON.stringify(finalRows)}`
  );
  expect(finalRows.every((row) => row.hasTri === 1 && row.hasBi === 1), "final FTS rows missing");
  const finalPosts = (await snapshot(group)).posts;
  expect(finalPosts === 3, `final posts ${finalPosts} != 3`);
  expect(Math.max(...finalRows.map((row) => row.id)) === h1, "max post id changed during repair");

  const afterLan = await searchPosts(group, cookie, "蓝砂");
  const afterShi = await searchPosts(group, cookie, "石墨桥");
  const expectedIds = [byGuid.get(u1).id, byGuid.get(u2).id].sort((a, b) => a - b);
  for (const [label, result] of [
    ["蓝砂", afterLan],
    ["石墨桥", afterShi]
  ]) {
    expect(result.status === 200, `after search ${label} HTTP ${result.status} ${truncate(result.text)}`);
    expect(result.body && Array.isArray(result.body.posts), `after search ${label} missing posts array: ${truncate(JSON.stringify(result.body))}`);
    expect(result.body && !result.body.searchError, `after search ${label} searchError: ${truncate(JSON.stringify(result.body))}`);
    const ids = result.body.posts.map((post) => post.id);
    expect(ids.every((id) => Number.isSafeInteger(id)), `after search ${label} invalid post ids: ${JSON.stringify(ids)}`);
    expect(
      JSON.stringify(ids.slice().sort((a, b) => a - b)) === JSON.stringify(expectedIds),
      `after search ${label} ids ${JSON.stringify(ids)} != ${JSON.stringify(expectedIds)}`
    );
    expect(!ids.includes(byGuid.get(i1).id), `after search ${label} returned I1`);
    expect(new Set(ids).size === ids.length, `after search ${label} has duplicate ids`);
  }

  return { h0, h1, offRounds, finalRows };
}

async function runRepairScenario() {
  await runScenario("repair", runRepair);
}

async function runRepairStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runRepairScenario();
}

async function runDuplicateSelfTest(ctx) {
  const group = await getGroup("v2-gate", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "2" });
  await seedDefault(group);
  const roundId = `duplicate-selftest-${RUN_STAMP}`;
  fixture.expectedDuplicateRounds.add(roundId);
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId,
      cut: "A",
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true,
      duplicateReceipt: true
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 1, cut: "A", path: "A", role: "sync" });
  return { duplicateStatus: round.duplicateStatus, duplicates: fixture.duplicates.slice() };
}

async function runDuplicateSelfTestStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runScenario("duplicate-selftest", runDuplicateSelfTest);
}

async function runGateScenarios() {
  await runScenario("p0-smoke", runP0Smoke);
  await runScenario("off-winner", runOffWinner);
  await runScenario("v2-loser", runV2Loser);
  await runScenario("queue-maintenance", runQueueMaintenance);
  await runScenario("active-v2-cuts", runActiveV2Cuts);
}

async function runGateStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runGateScenarios();
}

async function runV3Scenarios() {
  await runScenario("v3-gate-matrix", runV3GateMatrix);
  await runScenario("v3-release-failed", runV3ReleaseFailed);
  await runScenario("v3-delayed-release", runV3ReleaseBeforeBackground);
  await runScenario("v3-loser", runV3Loser);
  await runScenario("v3-queue-observation", runV3QueueObservation);
  await runScenario("v3-queue-producer", runV3QueueProducer);
  await runScenario("v3-queue-sync", runV3QueueSyncRound);
  await runScenario("v3-queue-consumer", runV3QueueConsumer);
  await runScenario("v3-queue-notify", runV3QueueNotify);
  await runScenario("v3-queue-maintenance-backfill", runV3QueueMaintenanceBackfill);
  await runScenario("v3-queue-maintenance-nonempty", runV3QueueMaintenanceNonempty);
  await runScenario("v3-cleanup", runV3Cleanup);
  await runScenario("v3-prune", runV3Prune);
  await runScenario("v3-index-build", runV3IndexBuild);
  await runScenario("v3-synthetic-probe", runV3SyntheticProbe);
  await runWindowScenarios();
}

async function runTimingRetryForced(ctx) {
  const group = await getGroup("timing-retry", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "0" });
  await seedDefault(group, { resetCursor: true });
  const before = await snapshot(group);
  expect(before.lastCronTiming === null, "timing-retry group did not start without a timing snapshot");
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `timing-retry-forced-${RUN_STAMP}`,
      off: true,
      fixtureMode: "503-then-200",
      log: true,
      clearGateBefore: true,
      scheduledTime: 51 * 60 * 1000
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, spanEmpty: true, role: "sync" });
  expect(round.rssRequests.length === 2, `${round.roundId} expected 503 then 200, got ${round.rssRequests.length} RSS requests`);
  const snap = await snapshot(group);
  expect(snap.posts === before.posts + 1, `${round.roundId} posts ${snap.posts} != ${before.posts + 1}`);
  const timing = snap.lastCronTiming;
  expect(timing && timing.forced === true && timing.sampled === false && timing.sampleRate === 2, `${round.roundId} retry timing metadata ${JSON.stringify(timing)}`);
  return { forced: timing.forced, sampled: timing.sampled, sampleRate: timing.sampleRate, rssRequests: round.rssRequests.length };
}

async function runTimingNotifyFailureForced(ctx) {
  const group = await getGroup("timing-notify", { INGEST_MODE: "inline", ABCD_EXPERIMENT: "0" });
  const seeded = await seedNotifyScenario(group, "provider");
  const before = await snapshot(group);
  expect(before.lastCronTiming === null, "timing-notify group did not start without a timing snapshot");
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `timing-notify-provider-fail-${RUN_STAMP}`,
      off: true,
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true,
      providerFail: true,
      scheduledTime: 51 * 60 * 1000
    })
  );
  assertDispatchAndReceipt(round, { drawCalls: 0, spanEmpty: true, role: "sync" });
  expect(round.rssRequests.length === 1, `${round.roundId} expected 1 RSS request, got ${round.rssRequests.length}`);
  let snap = await snapshot(group);
  expect(snap.pushLogs === 1, `${round.roundId} provider-fail pushLogs ${snap.pushLogs} != 1`);
  expect(snap.notificationCursor.postId === String(seeded.postIds[0]), `${round.roundId} cursor post ${snap.notificationCursor.postId} != ${seeded.postIds[0]}`);
  expect(snap.notificationCursor.subscriptionId === String(seeded.subIds[0]), `${round.roundId} cursor sub ${snap.notificationCursor.subscriptionId} != ${seeded.subIds[0]}`);
  expect(snap.notificationCursor.channel === "email", `${round.roundId} cursor channel ${snap.notificationCursor.channel} != email`);
  const firstTiming = snap.lastCronTiming;
  expect(firstTiming && firstTiming.ok === true && firstTiming.forced === true && firstTiming.sampled === false && firstTiming.sampleRate === 2, `${round.roundId} external-failure timing metadata ${JSON.stringify(firstTiming)}`);
  expect(firstTiming.timings.notifications.attempts === 1 && firstTiming.timings.notifications.matches === 1, `${round.roundId} notification timing ${JSON.stringify(firstTiming.timings.notifications)}`);

  const retryRound = recordRound(
    ctx,
    await runRound(group, {
      roundId: `timing-notify-provider-retry-${RUN_STAMP}`,
      off: true,
      fixtureMode: "ok",
      log: true,
      clearGateBefore: true,
      providerFail: true,
      scheduledTime: 51 * 60 * 1000
    })
  );
  assertDispatchAndReceipt(retryRound, { drawCalls: 0, spanEmpty: true, role: "sync" });
  snap = await snapshot(group);
  expect(snap.pushLogs === 1, `${retryRound.roundId} retry pushLogs ${snap.pushLogs} != 1`);
  expect(snap.notificationCursor.postId === String(seeded.postIds[0]) && snap.notificationCursor.subscriptionId === String(seeded.subIds[0]) && snap.notificationCursor.channel === "email", `${retryRound.roundId} retry cursor changed ${JSON.stringify(snap.notificationCursor)}`);
  const retryTiming = snap.lastCronTiming;
  expect(retryTiming && retryTiming.forced === true && retryTiming.sampled === false && retryTiming.sampleRate === 2, `${retryRound.roundId} retry timing metadata ${JSON.stringify(retryTiming)}`);
  expect(retryTiming.recordedAt !== firstTiming.recordedAt, `${retryRound.roundId} timing snapshot was not rewritten on retry`);
  expect(retryTiming.timings.notifications.attempts === 1 && retryTiming.timings.notifications.matches === 0, `${retryRound.roundId} retry notification timing ${JSON.stringify(retryTiming.timings.notifications)}`);
  return { cursor: snap.notificationCursor, pushLogs: snap.pushLogs, attempts: retryTiming.timings.notifications.attempts };
}

async function runTimingScenarios() {
  await runScenario("timing-retry-forced", runTimingRetryForced);
  await runScenario("timing-notify-failure-forced", runTimingNotifyFailureForced);
}

async function runTimingStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runTimingScenarios();
}

async function runWindowScenarios() {
  await runScenario("window-skip-outside", runWindowSkipOutside);
  await runScenario("window-below-threshold", runWindowBelowThreshold);
  await runScenario("window-below-threshold-stale-active", runWindowBelowThresholdStaleActive);
  await runScenario("window-state0", runWindowState0);
  await runScenario("window-state1-start", runWindowState1Start);
  await runScenario("window-state2-prune", runWindowState2Prune);
  await runScenario("lease-contended", runLeaseContended);
  await runScenario("merged-preflight-failure", runMergedPreflightFailure);
  await runScenario("overlap-cross-minute", runOverlapCrossMinute);
}

async function runWindowStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runWindowScenarios();
}

async function runV3Stage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runV3Scenarios();
}

async function runV3PruneStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runScenario("v3-prune", runV3Prune);
  await runScenario("v3-index-build", runV3IndexBuild);
}

async function runFullStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runGateScenarios();
  await runTimingScenarios();
  await runV3Scenarios();
  await runMatrixScenarios();
  await runRepairScenario();
}

const STAGES = {
  gate: runGateStage,
  v3: runV3Stage,
  "v3-prune": runV3PruneStage,
  timing: runTimingStage,
  window: runWindowStage,
  matrix: runMatrixStage,
  v1: runV1Stage,
  c2c: runC2CStage,
  d: runDStage,
  repair: runRepairStage,
  "duplicate-selftest": runDuplicateSelfTestStage,
  full: runFullStage
};

// ---------------------------------------------------------------------------
// Cleanup / port checks
// ---------------------------------------------------------------------------

function probePort(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return Promise.resolve(null);
  }
  const port = Number(target.port);
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = net.connect({ host: target.hostname, port });
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };
    const timer = setTimeout(() => finish("timeout"), 1000);
    socket.once("connect", () => finish("open"));
    socket.once("error", (error) => finish(error && error.code === "ECONNREFUSED" ? "closed" : "timeout"));
  });
}

async function isPortClosed(url) {
  if (!url) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const state = await probePort(url);
    if (state === "closed") return true;
    // An open port, timeout, or unclassified error does not prove closure.
    if (attempt < 2) await delay(200);
  }
  return false;
}

async function cleanupAll(success, options = {}) {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
  const cleanup = {
    success: false,
    errors: [],
    groups: [],
    fixtureClosed: false,
    dirsRemoved: true,
    cliRuns: 0
  };
  try {
    for (const group of groups) {
      if (group.worker) {
        try {
          await withTimeout(group.worker.dispose(), CLEANUP_TIMEOUT_MS, `${group.label} dispose`);
          group.disposed = true;
        } catch (error) {
          cleanup.errors.push(`${group.label} dispose: ${messageOf(error)}`);
        }
      }
      group.portClosed = await isPortClosed(group.workerUrl);
      if (group.portClosed === false) cleanup.errors.push(`${group.label} dev port still open: ${group.workerUrl}`);
    }

    if (!options.signal) {
      for (const group of groups) {
        if (!fs.existsSync(group.persist) || !fs.existsSync(group.configPath)) continue;
        try {
          group.schemaCheck = verifyFinalSchema(group);
          if (!group.schemaCheck.ok) {
            cleanup.errors.push(`${group.label} final schema missing: ${group.schemaCheck.missing.join(", ")}`);
          }
        } catch (error) {
          group.schemaCheck = { ok: false, error: messageOf(error) };
          cleanup.errors.push(`${group.label} final schema: ${messageOf(error)}`);
        }
      }
    }

    cleanup.fixtureClosed = await closeFixture();
    if (!cleanup.fixtureClosed) cleanup.errors.push("fixture server did not close");

    cleanup.cliActive = groups.some((group) =>
      group.cliRuns.some((run) => typeof run.status !== "number")
    );
    cleanup.cliAllCompleted = groups.every((group) =>
      group.cliRuns.every((run) => typeof run.status === "number")
    );
    if (!cleanup.cliAllCompleted) cleanup.errors.push("a child CLI process did not complete");

    for (const group of groups) {
      cleanup.cliRuns += group.cliRuns.length;
      if (success) {
        try {
          fs.rmSync(group.root, { recursive: true, force: true });
          group.removed = !fs.existsSync(group.root);
          if (!group.removed) {
            cleanup.dirsRemoved = false;
            cleanup.errors.push(`${group.label} run dir was not removed: ${group.root}`);
          }
        } catch (error) {
          cleanup.dirsRemoved = false;
          cleanup.errors.push(`${group.label} remove run dir: ${messageOf(error)}`);
        }
      } else {
        // Keep only sanitized evidence. Remove every config (both the v2 and
        // off config contain QA_RUN_TOKEN), the persist DB, and Wrangler's
        // temp state; never leave a token-bearing file behind on failure.
        try {
          for (const name of ["wrangler.jsonc", "wrangler.off.jsonc", "wrangler.qa.jsonc", "wrangler.migrate.jsonc"]) {
            fs.rmSync(path.join(group.root, name), { force: true });
          }
          if (group.offRoot) fs.rmSync(group.offRoot, { recursive: true, force: true });
          fs.rmSync(group.persist, { recursive: true, force: true });
          fs.rmSync(path.join(group.root, ".wrangler"), { recursive: true, force: true });
        } catch (error) {
          cleanup.errors.push(`${group.label} remove config/persist: ${messageOf(error)}`);
        }
      }
    }
    cleanup.success = cleanup.errors.length === 0;
  } finally {
    cleaned = true;
  }
  return cleanup;
  })();
  return cleanupPromise;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

function writeSummaryAtomic(summary) {
  const temp = `${SUMMARY_PATH}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, JSON.stringify(summary, null, 2));
  fs.renameSync(temp, SUMMARY_PATH);
}

function parseStage(argv) {
  const suiteIndex = argv.indexOf("--suite");
  if (suiteIndex !== -1) {
    const suite = argv[suiteIndex + 1];
    if (suite !== "repair") throw new Error("--suite supports only repair");
    return "repair";
  }
  const index = argv.indexOf("--stage");
  if (index === -1) return DEFAULT_STAGE;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error("--stage requires a value");
  return value;
}

let emergencyStarted = false;
async function emergencyExit(code) {
  if (emergencyStarted) return;
  emergencyStarted = true;
  const watchdogMs = Math.max(30000, CLEANUP_TIMEOUT_MS * Math.max(1, groups.length) + 5000);
  const watchdog = setTimeout(() => {
    console.error("cleanup watchdog: forcing exit");
    process.exit(code);
  }, watchdogMs);
  watchdog.unref();
  try {
    if (!cleaned) await cleanupAll(false, { signal: true });
  } catch {
    // The watchdog above still bounds the total shutdown time.
  }
  clearTimeout(watchdog);
  process.exit(code);
}

function onSigint() {
  void emergencyExit(130);
}

function onSigterm() {
  void emergencyExit(143);
}

function ownSignals() {
  // Wrangler installs its own SIGTERM handler after startWorker and can exit
  // before our async cleanup (leaving token-bearing configs). The harness owns
  // this process; dispose the worker ourselves and keep only our handlers.
  process.removeAllListeners("SIGINT");
  process.removeAllListeners("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
}

ownSignals();

async function main() {
  const stage = parseStage(process.argv);
  const startedAt = new Date();
  let blocked = false;
  try {
    assertNotPruneWindow();
    const runner = STAGES[stage];
    if (!runner) throw new Error(`unknown stage ${stage}; known stages: ${Object.keys(STAGES).join(", ")}`);
    await runner();
  } catch (error) {
    blocked = Boolean(error && error.blocked);
    if (blocked) {
      console.log(`BLOCKED ${stage}: ${messageOf(error)}`);
    } else {
      console.log(`FAIL harness: ${messageOf(error)}`);
    }
    scenarios.push({
      name: `harness:${stage}`,
      status: blocked ? "BLOCKED" : "FAIL",
      roundId: "",
      evidencePath: null,
      ms: 0,
      error: messageOf(error)
    });
  }

  const fixtureClosedBeforeStatus = await closeFixture();
  if (!fixtureClosedBeforeStatus) {
    scenarios.push({
      name: "fixture:close",
      status: "FAIL",
      roundId: "",
      evidencePath: null,
      ms: 0,
      error: "fixture server did not close before final status"
    });
  }
  const unexpectedDuplicates = fixture.duplicates.filter((id) => !fixture.expectedDuplicateRounds.has(id));
  if (unexpectedDuplicates.length > 0) {
    scenarios.push({
      name: "fixture:duplicate-receipts",
      status: "FAIL",
      roundId: unexpectedDuplicates.join(","),
      evidencePath: null,
      ms: 0,
      error: `duplicate receipts: ${unexpectedDuplicates.join(",")}`
    });
  }

  const anyFailure = scenarios.some((scenario) => scenario.status === "FAIL");
  const anyBlocked = scenarios.some((scenario) => scenario.status === "BLOCKED");
  const success = !anyFailure && !anyBlocked;
  let summaryWriteFailed = false;
  const summaryNow = () => ({
    mode: stage,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    summaryPath: SUMMARY_PATH,
    scenarios,
    groups: groups.map((group) => ({
      label: group.label,
      root: group.root,
      persist: group.persist,
      configPath: group.configPath,
      evidenceDir: group.evidenceDir,
      workerUrl: group.workerUrl,
      migrations: group.migrations,
      coreSchema: group.coreSchema,
      disposed: group.disposed,
      portClosed: group.portClosed,
      oldPortClosed: group.oldPortClosed ?? null,
      schemaCheck: group.schemaCheck,
      removed: group.removed,
      cliRuns: group.cliRuns
    })),
    cleanup: null,
    duplicates: fixture.duplicates
  });
  try {
    writeSummaryAtomic(summaryNow());
  } catch (error) {
    summaryWriteFailed = true;
    console.error(`failed to write pre-cleanup summary ${SUMMARY_PATH}: ${messageOf(error)}`);
  }
  const cleanup = await cleanupAll(success && !summaryWriteFailed);
  const cleanupOk = Boolean(cleanup && cleanup.success);
  const finishedAt = new Date();

  const summary = {
    mode: stage,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    summaryPath: SUMMARY_PATH,
    scenarios,
    groups: groups.map((group) => ({
      label: group.label,
      root: group.root,
      persist: group.persist,
      configPath: group.configPath,
      evidenceDir: group.evidenceDir,
      workerUrl: group.workerUrl,
      migrations: group.migrations,
      coreSchema: group.coreSchema,
      disposed: group.disposed,
      portClosed: group.portClosed,
      schemaCheck: group.schemaCheck,
      removed: group.removed,
      cliRuns: group.cliRuns
    })),
    cleanup,
    duplicates: fixture.duplicates
  };
  try {
    writeSummaryAtomic(summary);
  } catch (error) {
    summaryWriteFailed = true;
    console.error(`failed to write summary ${SUMMARY_PATH}: ${messageOf(error)}`);
  }
  if (!success || !cleanupOk) {
    console.log(`CLEANUP ${cleanupOk ? "PASS" : "FAIL"} evidence=${SUMMARY_PATH}`);
  } else {
    console.log(`CLEANUP PASS evidence=${SUMMARY_PATH}`);
  }
  console.log(`summary: ${SUMMARY_PATH}`);
  const kept = groups.filter((group) => !group.removed).map((group) => group.root);
  if (kept.length) console.log(`kept run dirs: ${kept.join(", ")}`);

  const exitCode = summaryWriteFailed ? 1 : anyBlocked || blocked ? 2 : anyFailure || !cleanupOk ? 1 : 0;
  process.exitCode = exitCode;
  // Safety net for a stray handle after cleanup; unref keeps the successful
  // path from waiting the extra time when every worker/server is really gone.
  const forceExit = setTimeout(() => process.exit(exitCode), CLEANUP_TIMEOUT_MS + 2000);
  forceExit.unref();
}

main().catch(async (error) => {
  console.error("harness crashed:", error && error.stack ? error.stack : error);
  try {
    await cleanupAll(false);
  } catch {
    // Best-effort; the process is already failing.
  }
  process.exitCode = 1;
});
