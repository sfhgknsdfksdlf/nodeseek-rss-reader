// Local-only QA entry for the C2 / D-no-FTS (inline-v2) experiment.
//
// This module is NEVER imported by `src/index.ts` or any deployed entry point.
// It wraps the real default Worker and the real `runScheduled` handler so the
// local harness can drive deterministic cut bytes, observe the root-span
// annotations, record the business D1 operations, and inject the three fixed
// failures from the approved design (design §5, §8.0–§8.3).
//
// Control routes are fixed operations only: there is no arbitrary SQL and no
// arbitrary URL surface. All control SQL runs on the RAW binding so it never
// enters the round's business D1 op log.

import realWorker, { runScheduled } from "../../src/index";
import type { ScheduledOptions } from "../../src/index";
import { safeSyncRss } from "../../src/rss";
import {
  annotateAbcdExperiment,
  getAbcdQueueObservationTag,
  getAbcdVersion
} from "../../src/abcd-experiment";
import type { AbcdCut, AbcdCutC2Side, AbcdCutV3 } from "../../src/abcd-experiment";
import { ABCD_STAGE_IDS, abcdStageDictionaryInfo, createAbcdStageRecorder } from "../../src/abcd-stages";
import type { AbcdStageFn } from "../../src/abcd-stages";
import { resolveCronRole } from "../../src/cron-role";
import { INLINE_TICK_KEY } from "../../src/inline-gate";
import { enqueueRss, sendMessages } from "../../src/ingest-producer";
import { buildIngestMessages } from "../../src/ingest-message";
import type { IngestMessageV1 } from "../../src/ingest-message";
import {
  DB_PRUNE_INDEX_STATE_KEY,
  DB_PRUNE_LEASE_KEY,
  buildAndVerifyReadStatesIndex,
  pruneOldPostsBySize
} from "../../src/prune";
import type { Env } from "../../src/types";

// QA-only vars. They are supplied by the harness-generated local config and
// must never be added to the deployed Worker env.
interface QaEnv extends Env {
  QA_RUN_TOKEN?: string;
  QA_FIXTURE_ORIGIN?: string;
  QA_D1_LOG?: string;
}

type D1FailKind =
  | "dedupe-once"
  | "fts-once"
  | "posts-once"
  | "release-once"
  | "fts-repair-once"
  | "fts-prepare-once"
  | "pushlog-once"
  // Fails the merged cron-preflight batch exactly once; the invocation then
  // falls back to the three separate reads and must continue syncing.
  | "preflight-once"
  // Fails the merged batch and the readCronState fallback read, ending the
  // invocation before any sync (the "fallback also failed" end state).
  | "preflight-fallback-once";

// Deterministic clock modes for the prune-window seam (`ScheduledOptions.now`).
// Times are anchored to the dispatch day in UTC so seeds stay same-day.
type ClockMode =
  | "outside"
  | "window"
  | "boundary-232959"
  | "boundary-2330"
  | "boundary-0000"
  // Window time until the first prune delete batch is observed, midnight after.
  | "window-then-midnight";

interface ClockState {
  now(): Date;
  flipMidnight(): void;
}

interface RoundParams {
  roundId: string;
  cut: AbcdCut | AbcdCutV3 | undefined;
  fail: D1FailKind | undefined;
  logD1: boolean;
  off: boolean;
  probe: boolean;
  queueObservation: boolean;
  queueRound: boolean;
  providerFail: boolean;
  randomValue?: number;
  clockIso?: string;
  clockMode?: ClockMode;
  // QA-only override for the `SELECT 1` size probe, so the windowed prune can
  // run against the small local database without seeding hundreds of MB.
  fakeSizeBytes?: number;
  qaScheduledTime?: number;
}

interface SpanAttribute {
  key: string;
  value: string;
}

interface DrawCounter {
  calls: number;
}

interface QaMarker {
  roundId: string;
  cron: string;
  scheduledTime: number;
  drawCalls: number;
  drained: boolean;
}

interface BoundedSnapshot {
  posts: number | null;
  lastSyncAt: string | null;
  searchIndex: { lastPostId: number; complete: number } | null;
  fts: string[];
  marker: QaMarker | null;
}

interface ControlSnapshot {
  round: string | null;
  marker: QaMarker | null;
  lastSyncAt: string | null;
  posts: number;
  maxPostId: number;
  searchComplete: number | null;
  inlineTickMinute: string | null;
  notificationCursor: {
    postId: string | null;
    subscriptionId: string | null;
    channel: string | null;
  };
  pushLogs: number;
  fts: string[];
  lease: string | null;
  indexState: string | null;
  indexStateUpdatedAt: string | null;
  pruneActive: boolean;
  deletedToday: number;
  blockedFull: boolean;
  lastCronTiming: unknown;
}

interface D1OpLog {
  opId: number;
  op: "first" | "all" | "run" | "raw" | "batch" | "exec";
  sql: string;
  argsCount: number;
  syncArgs?: Array<string | number | null> | null;
  batchSize?: number;
  changes?: number | null;
  error?: string;
  statements?: Array<{
    sql: string;
    changes: number | null;
    syncArgs?: Array<string | number | null> | null;
  }>;
}

interface D1Faults {
  matched: number;
  injected: number;
}

interface DrainResult {
  ok: boolean;
  total: number;
  waves: number;
  errors: string[];
}

interface QaReceipt {
  roundId: string;
  cron: string;
  role: string;
  scheduledTime: number;
  drawCalls: number;
  version: string | null;
  queueObservation: boolean;
  queueSent: number[];
  spanAttributes: SpanAttribute[];
  d1Ops: D1OpLog[];
  d1Faults: D1Faults;
  drained: boolean;
  drain: DrainResult;
  marker: QaMarker | null;
  snapshot: BoundedSnapshot | null;
  handlerError: string | null;
  controlError: string | null;
}

interface StatementMeta {
  real: D1PreparedStatement;
  sql: string;
  normalizedSql: string;
  argsCount: number;
  values: unknown[];
}

const QA_MARKER_KEY = "qa_marker";
const DRAIN_WAVE_LIMIT = 50;
// QA runs default the timing-sampling seam to a minute divisible by 50 so
// existing timing scenarios stay deterministic; tests can override it with the
// scheduledTime begin parameter.
const QA_DEFAULT_SCHEDULED_TIME = 50 * 60 * 1000;

const V1_CUT_BYTES: Partial<Record<AbcdCut, number>> = { A: 0, B: 1, C: 2, D: 3 };
const V2_CUT_BYTES: Record<AbcdCut, number> = { A: 0, B: 1, C2: 2, C: 3, D: 4, D_no_fts: 5 };
// v3 last-byte slot for every cut. D can use slots 11..15; 11 is the canonical
// forced value so the harness exercises the first D slot.
const V3_CUT_BYTES: Record<AbcdCutV3, number> = {
  A: 0,
  B_state_prelease: 1,
  B_lease_acquire: 2,
  B: 3,
  C2_fetch_decode: 4,
  C2_split: 5,
  C2_guid_extract: 6,
  C2_feed_dedupe: 7,
  C2_existing_query: 8,
  C2: 9,
  C: 10,
  D: 11
};
const V1_CUTS: ReadonlySet<AbcdCut> = new Set(["A", "B", "C", "D"]);
const V2_CUTS: ReadonlySet<AbcdCut> = new Set(["A", "B", "C2", "C", "D", "D_no_fts"]);
const V3_CUTS: ReadonlySet<AbcdCutV3> = new Set(Object.keys(V3_CUT_BYTES) as AbcdCutV3[]);

let currentRound: RoundParams | null = null;

// ---------------------------------------------------------------------------
// Small typed helpers
// ---------------------------------------------------------------------------

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

function badRequest(error: string): Response {
  return jsonResponse({ ok: false, error }, 400);
}

function methodNotAllowed(): Response {
  return jsonResponse({ ok: false, error: "method not allowed" }, 405);
}

function authorized(url: URL, env: QaEnv): boolean {
  const expected = env.QA_RUN_TOKEN;
  if (!expected) return false;
  return url.searchParams.get("token") === expected;
}

function requireDb(env: QaEnv): D1Database {
  if (!env.DB) throw new Error("QA entry requires the DB binding");
  return env.DB;
}

function parseMarker(raw: string | null | undefined): QaMarker | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (_error) {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { roundId, cron, scheduledTime, drawCalls, drained } = parsed;
  if (
    typeof roundId !== "string" ||
    typeof cron !== "string" ||
    typeof scheduledTime !== "number" ||
    typeof drawCalls !== "number" ||
    typeof drained !== "boolean"
  ) {
    return null;
  }
  return { roundId, cron, scheduledTime, drawCalls, drained };
}

function parseCut(value: string | null): AbcdCut | null {
  switch (value) {
    case "A":
    case "B":
    case "C2":
    case "C":
    case "D":
    case "D_no_fts":
      return value;
    default:
      return null;
  }
}

function parseCutV3(value: string | null): AbcdCutV3 | null {
  switch (value) {
    case "A":
    case "B_state_prelease":
    case "B_lease_acquire":
    case "B":
    case "C2_fetch_decode":
    case "C2_split":
    case "C2_guid_extract":
    case "C2_feed_dedupe":
    case "C2_existing_query":
    case "C2":
    case "C":
    case "D":
      return value;
    default:
      return null;
  }
}

function parsePrefixCut(value: string | null): AbcdCutC2Side | null {
  switch (value) {
    case "C2_fetch_decode":
    case "C2_split":
    case "C2_guid_extract":
    case "C2_feed_dedupe":
    case "C2_existing_query":
    case "C2":
    case "C":
      return value;
    default:
      return null;
  }
}

function parseFail(value: string | null): D1FailKind | null | undefined {
  if (value === null || value === "") return undefined;
  switch (value) {
    case "dedupe-once":
    case "fts-once":
    case "posts-once":
    case "release-once":
    case "fts-repair-once":
    case "fts-prepare-once":
    case "pushlog-once":
    case "preflight-once":
    case "preflight-fallback-once":
      return value;
    default:
      return null;
  }
}

function parseLog(value: string | null): boolean | null {
  if (value === null || value === "") return false;
  if (value === "1") return true;
  if (value === "0") return false;
  return null;
}

function changesOf(result: D1Result<unknown> | undefined): number | null {
  const changes = result?.meta?.changes;
  return typeof changes === "number" && Number.isFinite(changes) ? changes : null;
}

// ---------------------------------------------------------------------------
// Fake tracing span (records the real annotation calls in order)
// ---------------------------------------------------------------------------

class QaSpan implements Span {
  readonly isTraced = true;
  private readonly sink: SpanAttribute[];

  constructor(sink: SpanAttribute[] = []) {
    this.sink = sink;
  }

  setAttribute(key: string, value?: boolean | number | string): void {
    this.sink.push({ key, value: value === undefined ? "" : String(value) });
  }
}

class QaTracing implements Tracing {
  readonly Span = QaSpan;
  private readonly span: QaSpan;

  constructor(sink: SpanAttribute[]) {
    this.span = new QaSpan(sink);
  }

  enterSpan<T, A extends unknown[]>(_name: string, callback: (span: Span, ...args: A) => T, ...args: A): T {
    return callback(this.span, ...args);
  }

  getActiveSpan(): Span | undefined {
    return this.span;
  }
}

class QaQueue implements Queue<IngestMessageV1> {
  readonly sent: IngestMessageV1[] = [];
  private readonly failAfter: number | undefined;

  constructor(failAfter?: number) {
    this.failAfter = failAfter;
  }

  async metrics(): Promise<QueueMetrics> {
    return { backlogCount: this.sent.length, backlogBytes: 0 };
  }

  async send(message: IngestMessageV1, _options?: QueueSendOptions): Promise<QueueSendResponse> {
    this.sent.push(message);
    return { metadata: { metrics: { backlogCount: this.sent.length, backlogBytes: 0 } } };
  }

  async sendBatch(
    messages: Iterable<MessageSendRequest<IngestMessageV1>>,
    _options?: QueueSendBatchOptions
  ): Promise<QueueSendBatchResponse> {
    if (this.failAfter !== undefined && this.sent.length >= this.failAfter) {
      throw new Error("QA queue send failure");
    }
    for (const request of messages) this.sent.push(request.body);
    return { metadata: { metrics: { backlogCount: this.sent.length, backlogBytes: 0 } } };
  }
}

// ---------------------------------------------------------------------------
// Forced cut sampling
// ---------------------------------------------------------------------------

function createForcedDraw(
  cut: AbcdCut | AbcdCutV3,
  version: "1" | "2" | "3",
  counter: DrawCounter
): (length: number) => Uint8Array {
  return (length: number): Uint8Array => {
    counter.calls += 1;
    if (version === "1") {
      if (length !== 1) throw new Error(`QA forced draw expected 1 byte for v1, got ${length}`);
      const byte = (V1_CUT_BYTES as Record<string, number | undefined>)[cut];
      if (byte === undefined) throw new Error(`QA forced cut ${cut} is not valid for v1`);
      return new Uint8Array([byte]);
    }
    if (length !== 4) throw new Error(`QA forced draw expected 4 bytes for v${version}, got ${length}`);
    if (version === "2") {
      const byte = (V2_CUT_BYTES as Record<string, number | undefined>)[cut];
      if (byte === undefined) throw new Error(`QA forced cut ${cut} is not valid for v2`);
      return new Uint8Array([byte, 0, 0, 0]);
    }
    const slot = (V3_CUT_BYTES as Record<string, number | undefined>)[cut];
    if (slot === undefined) throw new Error(`QA forced cut ${cut} is not valid for v3`);
    return new Uint8Array([0, 0, 0, slot]);
  };
}

function createProbeDraw(counter: DrawCounter): (length: number) => Uint8Array {
  return (length: number): Uint8Array => {
    counter.calls += 1;
    throw new Error(`QA draw probe must not be called (length=${length}); experiment is inactive for this round`);
  };
}

async function drainWaitUntil(promises: Promise<unknown>[]): Promise<DrainResult> {
  let index = 0;
  let waves = 0;
  const errors: string[] = [];
  while (index < promises.length) {
    if (waves >= DRAIN_WAVE_LIMIT) {
      errors.push(`drain wave limit ${DRAIN_WAVE_LIMIT} exceeded`);
      break;
    }
    const wave = promises.slice(index);
    index = promises.length;
    const settled = await Promise.allSettled(wave);
    waves += 1;
    for (const result of settled) {
      if (result.status === "rejected") errors.push(messageOf(result.reason));
    }
  }
  return { ok: index >= promises.length && errors.length === 0, total: promises.length, waves, errors };
}

// ---------------------------------------------------------------------------
// D1 recording / fault-injection proxy
// ---------------------------------------------------------------------------

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().toUpperCase();
}

function displaySql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

const DEDUPE_PREFIX = normalizeSql("SELECT guid FROM posts WHERE guid IN (");
const FTS_INSERT_MARKER = normalizeSql("INSERT INTO posts_search_trigram");
const POSTS_INSERT_MARKER = normalizeSql("INSERT OR IGNORE INTO posts");
const LEASE_RELEASE_PREFIX = normalizeSql("DELETE FROM sync_state WHERE key = ? AND value = ?");

function containsPostsInsert(normalizedSql: string): boolean {
  const index = normalizedSql.indexOf(POSTS_INSERT_MARKER);
  if (index < 0) return false;
  const next = normalizedSql.charAt(index + POSTS_INSERT_MARKER.length);
  return next === "" || next === " " || next === "(";
}

class QaD1Recorder {
  readonly ops: D1OpLog[] = [];
  readonly faults: D1Faults = { matched: 0, injected: 0 };
  private readonly metas = new WeakMap<object, StatementMeta>();
  private readonly fail: D1FailKind | undefined;
  private readonly leaseAliases = new Map<string, string>();
  private readonly fakeSizeBytes: number | undefined;
  private readonly onPruneDeleteBatch: (() => void) | undefined;
  private pruneDeleteSeen = false;
  private nextOpId = 1;
  private nextLeaseAlias = 1;
  private readonly injectedKinds = new Set<string>();

  constructor(
    fail: D1FailKind | undefined,
    options: { fakeSizeBytes?: number; onPruneDeleteBatch?: () => void } = {}
  ) {
    this.fail = fail;
    this.fakeSizeBytes = options.fakeSizeBytes;
    this.onPruneDeleteBatch = options.onPruneDeleteBatch;
  }

  // Overrides the `SELECT 1` size probe so the windowed prune can observe a
  // database above its trigger threshold without seeding hundreds of MB.
  applySize<T>(result: D1Result<T>): D1Result<T> {
    if (this.fakeSizeBytes === undefined) return result;
    return { ...result, meta: { ...result.meta, size_after: this.fakeSizeBytes } };
  }

  private notePruneDelete(): void {
    if (this.pruneDeleteSeen) return;
    this.pruneDeleteSeen = true;
    this.onPruneDeleteBatch?.();
  }

  noteDeleteBatch(metas: readonly StatementMeta[]): void {
    if (metas.some((meta) => meta.normalizedSql.startsWith("DELETE FROM POSTS WHERE"))) this.notePruneDelete();
  }

  noteDeleteRun(normalizedSql: string): void {
    if (normalizedSql.startsWith("DELETE FROM POSTS WHERE")) this.notePruneDelete();
  }

  register(wrapper: object, meta: StatementMeta): void {
    this.metas.set(wrapper, meta);
  }

  metaOf(statement: D1PreparedStatement): StatementMeta | undefined {
    return this.metas.get(statement);
  }

  realOf(statement: D1PreparedStatement): D1PreparedStatement {
    return this.metaOf(statement)?.real ?? statement;
  }

  argsOf(meta: StatementMeta): Array<string | number | null> | null {
    return this.syncArgs(meta.sql, meta.values);
  }

  log(op: D1OpLog["op"], sql: string, argsCount: number, values: unknown[] = []): D1OpLog {
    const entry: D1OpLog = {
      opId: this.nextOpId,
      op,
      sql: displaySql(sql),
      argsCount,
      syncArgs: this.syncArgs(sql, values)
    };
    this.nextOpId += 1;
    this.ops.push(entry);
    return entry;
  }

  logBatch(metas: readonly StatementMeta[]): D1OpLog {
    const entry: D1OpLog = {
      opId: this.nextOpId,
      op: "batch",
      sql: "batch",
      argsCount: 0,
      batchSize: metas.length,
      statements: metas.map((meta) => ({
        sql: displaySql(meta.sql),
        changes: null,
        syncArgs: this.syncArgs(meta.sql, meta.values)
      }))
    };
    this.nextOpId += 1;
    this.ops.push(entry);
    return entry;
  }

  private syncArgs(sql: string, values: unknown[]): Array<string | number | null> | null {
    if (!normalizeSql(sql).includes("SYNC_STATE")) return null;
    const out: Array<string | number | null> = [];
    let minuteValue = false;
    let leaseValue = false;
    for (const value of values) {
      if (minuteValue) {
        out.push("<minute>");
        minuteValue = false;
        continue;
      }
      if (leaseValue) {
        const raw = String(value);
        let alias = this.leaseAliases.get(raw);
        if (!alias) {
          alias = `lease#${this.nextLeaseAlias}`;
          this.nextLeaseAlias += 1;
          this.leaseAliases.set(raw, alias);
        }
        out.push(alias);
        leaseValue = false;
        continue;
      }
      if (typeof value === "string" && value === "last_inline_tick_minute") {
        out.push(value);
        minuteValue = true;
        continue;
      }
      if (typeof value === "string" && value === "db_prune_lease") {
        out.push(value);
        leaseValue = true;
        continue;
      }
      if (value === null || value === undefined) {
        out.push(null);
        continue;
      }
      if (typeof value === "number" || typeof value === "boolean") {
        out.push(typeof value === "boolean" ? String(value) : value);
        continue;
      }
      if (typeof value !== "string") {
        out.push("<value>");
        continue;
      }
      if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
        out.push("<iso>");
        continue;
      }
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
        let alias = this.leaseAliases.get(value);
        if (!alias) {
          alias = `lease#${this.nextLeaseAlias}`;
          this.nextLeaseAlias += 1;
          this.leaseAliases.set(value, alias);
        }
        out.push(alias);
        continue;
      }
      out.push(value.length > 80 ? "<long>" : value);
    }
    return out;
  }

  dedupeFault(normalizedSql: string): Error | null {
    if (this.fail !== "dedupe-once") return null;
    if (!normalizedSql.startsWith(DEDUPE_PREFIX)) return null;
    this.faults.matched += 1;
    return this.inject("dedupe-once");
  }

  prepareFault(normalizedSql: string): Error | null {
    if (this.fail !== "fts-prepare-once") return null;
    if (!normalizedSql.startsWith("DELETE FROM POSTS_SEARCH_TRIGRAM WHERE ROWID = ?")) return null;
    this.faults.matched += 1;
    return this.inject("fts-prepare-once");
  }

  batchFault(metas: readonly StatementMeta[]): Error | null {
    if (this.fail === "release-once") {
      const release = metas.some(
        (meta) => meta.normalizedSql.startsWith(LEASE_RELEASE_PREFIX) && meta.values.includes(DB_PRUNE_LEASE_KEY)
      );
      if (!release) return null;
      this.faults.matched += 1;
      return this.inject("release-once");
    }
    if (this.fail === "preflight-once" || this.fail === "preflight-fallback-once") {
      if (!metas.some((meta) => meta.normalizedSql.includes("AS INDEX_VALUE"))) return null;
      this.faults.matched += 1;
      return this.inject("preflight:merged");
    }
    if (this.fail !== "fts-once" && this.fail !== "posts-once" && this.fail !== "fts-repair-once") return null;
    const present =
      this.fail === "posts-once"
        ? metas.some((meta) => containsPostsInsert(meta.normalizedSql))
        : metas.some((meta) => meta.normalizedSql.includes(FTS_INSERT_MARKER));
    if (!present) return null;
    this.faults.matched += 1;
    return this.inject(this.fail === "fts-repair-once" ? "fts-repair-once:batch" : this.fail);
  }

  firstFault(normalizedSql: string): Error | null {
    if (this.fail !== "preflight-fallback-once") return null;
    if (!normalizedSql.includes("AS INDEX_VALUE")) return null;
    this.faults.matched += 1;
    return this.inject("preflight:state");
  }

  // Fails the prune-lease release exactly once (raw batch or single run). This
  // is a QA-only failure injection: production semantics are unchanged, it only
  // lets the harness prove that a failed release leaves the lease in place.
  runFault(normalizedSql: string, values: readonly unknown[]): Error | null {
    if (this.fail === "release-once") {
      if (!normalizedSql.startsWith(LEASE_RELEASE_PREFIX)) return null;
      if (!values.some((value) => value === DB_PRUNE_LEASE_KEY)) return null;
      this.faults.matched += 1;
      return this.inject("release-once");
    }
    if (this.fail === "fts-repair-once") {
      // Fail the complete=0 repair mark after the diagnostic write succeeded,
      // forcing the consumer to retry instead of ACKing the unindexed post.
      if (!normalizedSql.startsWith("UPDATE SEARCH_INDEX_STATE SET COMPLETE = 0")) return null;
      this.faults.matched += 1;
      return this.inject("fts-repair-once:repair");
    }
    if (this.fail === "pushlog-once") {
      // A failed external send must still be visible even when its push-log
      // write fails; the external_failure bit is set before this call.
      if (!normalizedSql.startsWith("INSERT INTO PUSH_LOGS")) return null;
      this.faults.matched += 1;
      return this.inject("pushlog-once");
    }
    return null;
  }

  private inject(kind: string): Error | null {
    if (this.injectedKinds.has(kind)) return null;
    this.injectedKinds.add(kind);
    this.faults.injected += 1;
    return new Error(`QA injected D1 fault: ${kind}`);
  }
}

class QaStatement implements D1PreparedStatement {
  private readonly recorder: QaD1Recorder;
  private readonly real: D1PreparedStatement;
  private readonly sql: string;
  private readonly argsCount: number;
  private readonly values: unknown[];

  constructor(
    recorder: QaD1Recorder,
    real: D1PreparedStatement,
    sql: string,
    argsCount: number,
    values: unknown[] = []
  ) {
    this.recorder = recorder;
    this.real = real;
    this.sql = sql;
    this.argsCount = argsCount;
    this.values = values;
    this.recorder.register(this, { real, sql, normalizedSql: normalizeSql(sql), argsCount, values });
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new QaStatement(
      this.recorder,
      this.real.bind(...values),
      this.sql,
      this.argsCount + values.length,
      [...this.values, ...values]
    );
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const entry = this.recorder.log("first", this.sql, this.argsCount, this.values);
    try {
      const fault = this.recorder.firstFault(normalizeSql(this.sql));
      if (fault) {
        entry.error = fault.message;
        throw fault;
      }
      if (typeof colName === "string") return await this.real.first<T>(colName);
      return await this.real.first<T>();
    } catch (error) {
      entry.error = messageOf(error);
      throw error;
    }
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const entry = this.recorder.log("run", this.sql, this.argsCount, this.values);
    try {
      const normalized = normalizeSql(this.sql);
      const fault = this.recorder.runFault(normalized, this.values);
      if (fault) {
        entry.error = fault.message;
        throw fault;
      }
      this.recorder.noteDeleteRun(normalized);
      const result = await this.real.run<T>();
      entry.changes = changesOf(result);
      return this.recorder.applySize(result);
    } catch (error) {
      if (!entry.error) entry.error = messageOf(error);
      throw error;
    }
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const entry = this.recorder.log("all", this.sql, this.argsCount, this.values);
    try {
      const fault = this.recorder.dedupeFault(normalizeSql(this.sql));
      if (fault) {
        entry.error = fault.message;
        throw fault;
      }
      const result = await this.real.all<T>();
      entry.changes = changesOf(result);
      return result;
    } catch (error) {
      if (!entry.error) entry.error = messageOf(error);
      throw error;
    }
  }

  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[] | [string[], ...T[]]> {
    const entry = this.recorder.log("raw", this.sql, this.argsCount, this.values);
    try {
      if (options?.columnNames) return await this.real.raw<T>({ columnNames: true });
      return await this.real.raw<T>();
    } catch (error) {
      entry.error = messageOf(error);
      throw error;
    }
  }
}

class QaDb implements D1Database {
  private readonly realDb: D1Database;
  private readonly recorder: QaD1Recorder;

  constructor(realDb: D1Database, recorder: QaD1Recorder) {
    this.realDb = realDb;
    this.recorder = recorder;
  }

  prepare(query: string): D1PreparedStatement {
    const fault = this.recorder.prepareFault(normalizeSql(query));
    if (fault) throw fault;
    return new QaStatement(this.recorder, this.realDb.prepare(query), query, 0);
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const metas = statements.map(
      (statement): StatementMeta =>
        this.recorder.metaOf(statement) ?? { real: statement, sql: "", normalizedSql: "", argsCount: 0, values: [] }
    );
    const entry = this.recorder.logBatch(metas);
    try {
      const fault = this.recorder.batchFault(metas);
      if (fault) {
        entry.error = fault.message;
        throw fault;
      }
      this.recorder.noteDeleteBatch(metas);
      const realStatements = statements.map((statement) => this.recorder.realOf(statement));
      const rawResults = await this.realDb.batch<T>(realStatements);
      const results = rawResults.map((result, index) =>
        metas[index]?.normalizedSql === "SELECT 1" ? this.recorder.applySize(result) : result
      );
      entry.statements = metas.map((meta, index) => ({
        sql: displaySql(meta.sql),
        changes: changesOf(results[index]),
        syncArgs: entry.statements?.[index]?.syncArgs ?? this.recorder.argsOf(meta)
      }));
      return results;
    } catch (error) {
      if (!entry.error) entry.error = messageOf(error);
      throw error;
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const entry = this.recorder.log("exec", query, 0);
    try {
      return await this.realDb.exec(query);
    } catch (error) {
      entry.error = messageOf(error);
      throw error;
    }
  }

  withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint): D1DatabaseSession {
    return this.realDb.withSession(constraintOrBookmark);
  }

  dump(): Promise<ArrayBuffer> {
    return this.realDb.dump();
  }
}

// ---------------------------------------------------------------------------
// Control SQL (always raw binding)
// ---------------------------------------------------------------------------

function syncStateUpsertStatement(db: D1Database, key: string, value: string, updatedAt: string): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
    )
    .bind(key, value, updatedAt);
}

async function upsertSyncState(db: D1Database, key: string, value: string): Promise<void> {
  await syncStateUpsertStatement(db, key, value, new Date().toISOString()).run();
}

async function readBoundedSnapshot(db: D1Database): Promise<BoundedSnapshot> {
  const [postsRow, lastSyncRow, searchRow, ftsResult, markerRow] = await Promise.all([
    db.prepare("SELECT COUNT(*) AS n FROM posts").first<{ n: number }>(),
    db.prepare("SELECT value FROM sync_state WHERE key = 'last_sync_at'").first<{ value: string }>(),
    db
      .prepare("SELECT last_post_id, complete FROM search_index_state WHERE id = 1")
      .first<{ last_post_id: number; complete: number }>(),
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('posts_search_trigram','posts_search_bigrams') ORDER BY name"
      )
      .all<{ name: string }>(),
    db.prepare("SELECT value FROM sync_state WHERE key = ?").bind(QA_MARKER_KEY).first<{ value: string }>()
  ]);
  return {
    posts: postsRow ? postsRow.n : null,
    lastSyncAt: lastSyncRow ? lastSyncRow.value : null,
    searchIndex: searchRow ? { lastPostId: searchRow.last_post_id, complete: searchRow.complete } : null,
    fts: ftsResult.results.map((row) => row.name),
    marker: parseMarker(markerRow ? markerRow.value : null)
  };
}

async function seedDefault(
  db: D1Database,
  firstSyncDone: boolean,
  cleanupDue = false,
  resetCursor = false,
  releasedGuid: string | null = null
): Promise<void> {
  const now = new Date().toISOString();
  const cleanupStamp = cleanupDue ? new Date(Date.now() - 2 * 86400 * 1000).toISOString() : now;
  const statements: D1PreparedStatement[] = [
    ...(firstSyncDone
      ? [
          syncStateUpsertStatement(db, "first_sync_done", "1", now),
          db.prepare(
            "DELETE FROM sync_state WHERE key IN ('first_sync_guids','first_sync_started_at','first_sync_incomplete')"
          )
        ]
      : [
          db.prepare(
            "DELETE FROM sync_state WHERE key IN ('first_sync_done','first_sync_guids','first_sync_started_at','first_sync_incomplete')"
          )
        ]),
    syncStateUpsertStatement(db, "db_prune_index_state", "2", now),
    syncStateUpsertStatement(db, "last_cleanup_at", cleanupStamp, now),
    db
      .prepare(
        "INSERT INTO search_index_state (id, last_post_id, complete, updated_at) VALUES (1, 0, 1, ?) ON CONFLICT(id) DO UPDATE SET last_post_id = excluded.last_post_id, complete = excluded.complete, updated_at = excluded.updated_at"
      )
      .bind(now),
    db.prepare("DELETE FROM sync_state WHERE key = ?").bind(INLINE_TICK_KEY),
    db.prepare("DELETE FROM sync_state WHERE key = ?").bind(DB_PRUNE_LEASE_KEY),
    db.prepare("DELETE FROM push_logs"),
    db.prepare("DELETE FROM subscriptions"),
    ...(resetCursor
      ? [
          db.prepare(
            "DELETE FROM sync_state WHERE key IN ('notification_cursor_post_id','notification_cursor_subscription_id','notification_cursor_channel','notification_lease')"
          )
        ]
      : [])
  ];
  await db.batch(statements);
  if (firstSyncDone && releasedGuid) {
    const detail = JSON.stringify({
      reason: "timeout_released",
      startedAt: now,
      releasedAt: now,
      missingGuids: [releasedGuid]
    });
    await upsertSyncState(db, "first_sync_incomplete", detail);
  }
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_read_states_post_id ON read_states(post_id)").run();
}

async function seedEmpty(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM push_logs"),
    db.prepare("DELETE FROM read_states"),
    db.prepare("DELETE FROM posts_search_trigram"),
    db.prepare("DELETE FROM posts_search_bigrams"),
    db.prepare("DELETE FROM posts"),
    db.prepare("DELETE FROM subscriptions"),
    db.prepare("DELETE FROM search_index_state")
  ]);
}

async function seedPruneCandidates(db: D1Database, count: number): Promise<void> {
  await seedDefault(db, true, false, true);
  // Fixed far-past timestamps keep seeded candidates OLDER than the RSS fixture
  // pubDate, so a freshly synced post never displaces them on the first page.
  const old = new Date(Date.UTC(2020, 0, 1)).toISOString();
  const stamp = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (let index = 0; index < count; index += 1) {
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO posts (guid, title, link, content_html, content_text, author, board_key, published_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .bind(
          `qa-prune-${stamp}-${index}`,
          `QA prune ${index}`,
          `https://example.com/prune/${stamp}/${index}`,
          `<p>prune ${index}</p>`,
          `prune ${index}`,
          "qa",
          "qa",
          old,
          old
        )
    );
  }
  await db.batch(statements);
}

function parseClockMode(value: string | null): ClockMode | null {
  switch (value) {
    case "outside":
    case "window":
    case "boundary-232959":
    case "boundary-2330":
    case "boundary-0000":
    case "window-then-midnight":
      return value;
    default:
      return null;
  }
}

function parseClock(url: URL): { clockIso?: string; clockMode?: ClockMode; error: string | null } {
  const clockRaw = url.searchParams.get("clock");
  const clockModeRaw = url.searchParams.get("clockMode");
  if (clockRaw !== null && clockRaw !== "" && clockModeRaw !== null && clockModeRaw !== "") {
    return { error: "clock and clockMode are mutually exclusive" };
  }
  if (clockRaw !== null && clockRaw !== "") {
    const parsed = new Date(clockRaw);
    if (!Number.isFinite(parsed.getTime())) return { error: "clock must be an ISO timestamp" };
    return { clockIso: parsed.toISOString(), error: null };
  }
  if (clockModeRaw !== null && clockModeRaw !== "") {
    const mode = parseClockMode(clockModeRaw);
    if (!mode) {
      return { error: "clockMode must be outside, window, boundary-232959, boundary-2330, boundary-0000, or window-then-midnight" };
    }
    return { clockMode: mode, error: null };
  }
  return { error: null };
}

function parseFakeSize(url: URL): { fakeSizeBytes?: number; error: string | null } {
  const raw = url.searchParams.get("fakeSize");
  if (raw === null || raw === "") return { error: null };
  if (!/^\d+$/.test(raw)) return { error: "fakeSize must be a non-negative integer" };
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return { error: "fakeSize is out of range" };
  return { fakeSizeBytes: value, error: null };
}

async function beginRound(url: URL, env: QaEnv): Promise<Response> {
  const roundId = url.searchParams.get("round");
  if (!roundId || roundId.length > 200) return badRequest("round is required (max 200 chars)");
  const offRaw = url.searchParams.get("off");
  if (offRaw !== null && offRaw !== "" && offRaw !== "0" && offRaw !== "1") {
    return badRequest("off must be 1, 0, or absent");
  }
  const off = offRaw === "1";
  const probeRaw = url.searchParams.get("probe");
  if (probeRaw !== null && probeRaw !== "" && probeRaw !== "0" && probeRaw !== "1") {
    return badRequest("probe must be 1, 0, or absent");
  }
  const probe = probeRaw === "1";
  const randomRaw = url.searchParams.get("random");
  let randomValue: number | undefined;
  if (randomRaw !== null && randomRaw !== "") {
    if (randomRaw !== "0" && randomRaw !== "1") return badRequest("random must be 0, 1, or absent");
    randomValue = Number(randomRaw);
  }
  const clockParsed = parseClock(url);
  if (clockParsed.error) return badRequest(clockParsed.error);
  const sizeParsed = parseFakeSize(url);
  if (sizeParsed.error) return badRequest(sizeParsed.error);
  const scheduledTimeRaw = url.searchParams.get("scheduledTime");
  let qaScheduledTime: number | undefined;
  if (scheduledTimeRaw !== null && scheduledTimeRaw !== "") {
    if (!/^\d+$/.test(scheduledTimeRaw)) return badRequest("scheduledTime must be a non-negative integer");
    const parsed = Number(scheduledTimeRaw);
    if (!Number.isSafeInteger(parsed)) return badRequest("scheduledTime is out of range");
    qaScheduledTime = parsed;
  }
  const ingestMode = env.INGEST_MODE === "queue" ? "queue" : "inline";
  const version = getAbcdVersion(ingestMode, env.ABCD_EXPERIMENT);
  const queueTag = getAbcdQueueObservationTag(ingestMode, env.ABCD_EXPERIMENT);
  const cutRaw = url.searchParams.get("cut");
  const observeRaw = url.searchParams.get("observe");
  if (observeRaw !== null && observeRaw !== "" && observeRaw !== "0" && observeRaw !== "1") {
    return badRequest("observe must be 1, 0, or absent");
  }
  const observe = observeRaw === "1";
  const queueRaw = url.searchParams.get("queue");
  if (queueRaw !== null && queueRaw !== "" && queueRaw !== "0" && queueRaw !== "1") {
    return badRequest("queue must be 1, 0, or absent");
  }
  const queueRound = queueRaw === "1";
  if (queueRound && ingestMode !== "queue") return badRequest("queue=1 requires INGEST_MODE=queue");
  const providerRaw = url.searchParams.get("providerFail");
  if (providerRaw !== null && providerRaw !== "" && providerRaw !== "0" && providerRaw !== "1") {
    return badRequest("providerFail must be 1, 0, or absent");
  }
  const providerFail = providerRaw === "1";
  const fail = parseFail(url.searchParams.get("fail"));
  if (fail === null) {
    return badRequest("fail must be dedupe-once, fts-once, posts-once, release-once, fts-repair-once, fts-prepare-once, pushlog-once, preflight-once, preflight-fallback-once, or absent");
  }
  const logD1 = parseLog(url.searchParams.get("log"));
  if (logD1 === null) return badRequest("log must be 1, 0, or absent");
  const roundBase = {
    fail,
    logD1,
    providerFail,
    randomValue,
    clockIso: clockParsed.clockIso,
    clockMode: clockParsed.clockMode,
    fakeSizeBytes: sizeParsed.fakeSizeBytes,
    qaScheduledTime
  };
  const clockEcho = {
    clock: clockParsed.clockIso ?? null,
    clockMode: clockParsed.clockMode ?? null,
    fakeSize: sizeParsed.fakeSizeBytes ?? null,
    scheduledTime: qaScheduledTime ?? null
  };
  if (off) {
    if (cutRaw !== null) return badRequest("cut is mutually exclusive with off=1");
    if (queueRound) return badRequest("queue=1 is mutually exclusive with off=1");
    if (version !== undefined || queueTag !== undefined) {
      return badRequest("off=1 requires ABCD_EXPERIMENT to be off");
    }
    currentRound = { ...roundBase, roundId, cut: undefined, off: true, probe: true, queueObservation: false, queueRound: false };
    return jsonResponse({ ok: true, round: roundId, cut: null, version: null, off: true, probe: true, queueObservation: false, queueRound: false, random: randomValue ?? null, ...clockEcho });
  }
  if (observe) {
    if (ingestMode !== "queue") return badRequest("observe=1 requires INGEST_MODE=queue");
    if (cutRaw !== null) return badRequest("cut is not allowed for queue observation");
    currentRound = { ...roundBase, roundId, cut: undefined, off: false, probe: true, queueObservation: true, queueRound };
    return jsonResponse({ ok: true, round: roundId, cut: null, version: null, off: false, probe: true, queueObservation: true, queueRound, random: randomValue ?? null, ...clockEcho });
  }
  if (version !== undefined) {
    if (queueRound) return badRequest("queue=1 requires INGEST_MODE=queue");
    if (version === "3") {
      const cut = parseCutV3(cutRaw);
      if (!cut) return badRequest("cut is required and must be a v3 cut");
      currentRound = { ...roundBase, roundId, cut, off: false, probe, queueObservation: false, queueRound: false };
      return jsonResponse({ ok: true, round: roundId, cut, version, off: false, probe, queueObservation: false, queueRound: false, random: randomValue ?? null, ...clockEcho });
    }
    const cut = parseCut(cutRaw);
    if (!cut) return badRequest("cut is required and must be one of A,B,C2,C,D,D_no_fts");
    const allowed = version === "1" ? V1_CUTS : V2_CUTS;
    if (!allowed.has(cut)) return badRequest(`cut ${cut} is not valid for ABCD_EXPERIMENT=${version}`);
    currentRound = { ...roundBase, roundId, cut, off: false, probe, queueObservation: false, queueRound: false };
    return jsonResponse({ ok: true, round: roundId, cut, version, off: false, probe, queueObservation: false, queueRound: false, random: randomValue ?? null, ...clockEcho });
  }
  if (queueTag !== undefined) {
    if (cutRaw !== null) return badRequest("cut is not allowed for queue-v3 observation");
    currentRound = { ...roundBase, roundId, cut: undefined, off: false, probe: true, queueObservation: true, queueRound };
    return jsonResponse({ ok: true, round: roundId, cut: null, version: null, off: false, probe: true, queueObservation: true, queueRound, random: randomValue ?? null, ...clockEcho });
  }
  return badRequest('ABCD_EXPERIMENT must be exact "1", "2", or "3" to begin a round');
}

async function clearGate(env: QaEnv): Promise<Response> {
  const db = requireDb(env);
  const results = await db.batch([
    db.prepare("DELETE FROM sync_state WHERE key = ?").bind(INLINE_TICK_KEY),
    db.prepare("DELETE FROM sync_state WHERE key = ?").bind(DB_PRUNE_LEASE_KEY)
  ]);
  let changes = 0;
  for (const result of results) {
    const value = result.meta.changes;
    if (typeof value === "number") changes += value;
  }
  return jsonResponse({ ok: true, changes });
}

async function controlSnapshot(env: QaEnv): Promise<Response> {
  const db = requireDb(env);
  const [markerRow, lastSyncRow, postsRow, maxPostRow, searchRow, ftsResult, leaseRow, tickRow, cursorRows, pushRow, pruneStateRows, timingRow] = await Promise.all([
    db.prepare("SELECT value FROM sync_state WHERE key = ?").bind(QA_MARKER_KEY).first<{ value: string }>(),
    db.prepare("SELECT value FROM sync_state WHERE key = 'last_sync_at'").first<{ value: string }>(),
    db.prepare("SELECT COUNT(*) AS n FROM posts").first<{ n: number }>(),
    db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM posts").first<{ id: number }>(),
    db
      .prepare("SELECT last_post_id, complete FROM search_index_state WHERE id = 1")
      .first<{ last_post_id: number; complete: number }>(),
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('posts_search_trigram','posts_search_bigrams') ORDER BY name"
      )
      .all<{ name: string }>(),
    db.prepare("SELECT value FROM sync_state WHERE key = ?").bind(DB_PRUNE_LEASE_KEY).first<{ value: string }>(),
    db.prepare("SELECT value FROM sync_state WHERE key = ?").bind(INLINE_TICK_KEY).first<{ value: string }>(),
    db
      .prepare("SELECT key, value FROM sync_state WHERE key IN ('notification_cursor_post_id','notification_cursor_subscription_id','notification_cursor_channel')")
      .all<{ key: string; value: string }>(),
    db.prepare("SELECT COUNT(*) AS n FROM push_logs").first<{ n: number }>(),
    db
      .prepare("SELECT key, value, updated_at FROM sync_state WHERE key IN (?, 'db_prune_active', 'db_prune_deleted_today', 'db_prune_blocked_full')")
      .bind(DB_PRUNE_INDEX_STATE_KEY)
      .all<{ key: string; value: string; updated_at: string }>(),
    db.prepare("SELECT value FROM sync_state WHERE key = 'last_cron_timing'").first<{ value: string }>()
  ]);
  const cursor = new Map(cursorRows.results.map((row) => [row.key, row.value]));
  const pruneState = new Map(pruneStateRows.results.map((row) => [row.key, row]));
  const indexRow = pruneState.get(DB_PRUNE_INDEX_STATE_KEY);
  const deletedRaw = pruneState.get("db_prune_deleted_today")?.value ?? "";
  const deletedToday = Number(deletedRaw);
  let lastCronTiming: unknown = null;
  if (timingRow?.value) {
    try {
      lastCronTiming = JSON.parse(timingRow.value);
    } catch (_error) {
      lastCronTiming = null;
    }
  }
  const snapshot: ControlSnapshot = {
    round: currentRound ? currentRound.roundId : null,
    marker: parseMarker(markerRow ? markerRow.value : null),
    lastSyncAt: lastSyncRow ? lastSyncRow.value : null,
    posts: postsRow ? postsRow.n : 0,
    maxPostId: maxPostRow ? maxPostRow.id : 0,
    searchComplete: searchRow ? searchRow.complete : null,
    inlineTickMinute: tickRow ? tickRow.value : null,
    notificationCursor: {
      postId: cursor.get("notification_cursor_post_id") ?? null,
      subscriptionId: cursor.get("notification_cursor_subscription_id") ?? null,
      channel: cursor.get("notification_cursor_channel") ?? null
    },
    pushLogs: pushRow ? pushRow.n : 0,
    fts: ftsResult.results.map((row) => row.name),
    lease: leaseRow ? leaseRow.value : null,
    indexState: indexRow ? indexRow.value : null,
    indexStateUpdatedAt: indexRow ? indexRow.updated_at : null,
    pruneActive: pruneState.get("db_prune_active")?.value === "1",
    deletedToday: Number.isFinite(deletedToday) && deletedToday > 0 ? Math.floor(deletedToday) : 0,
    blockedFull: pruneState.get("db_prune_blocked_full")?.value === "1",
    lastCronTiming
  };
  return jsonResponse(snapshot);
}

async function seedRoute(url: URL, env: QaEnv): Promise<Response> {
  const modeRaw = url.searchParams.get("mode");
  const mode = modeRaw === null || modeRaw === "" ? "default" : modeRaw;
  if (
    mode !== "default" &&
    mode !== "first-sync" &&
    mode !== "first-sync-repair" &&
    mode !== "empty" &&
    mode !== "prune-candidates"
  ) {
    return badRequest("mode must be default, first-sync, first-sync-repair, empty, or prune-candidates");
  }
  const cleanupRaw = url.searchParams.get("cleanupDue");
  if (cleanupRaw !== null && cleanupRaw !== "" && cleanupRaw !== "0" && cleanupRaw !== "1") {
    return badRequest("cleanupDue must be 1, 0, or absent");
  }
  const resetCursorRaw = url.searchParams.get("resetCursor");
  if (resetCursorRaw !== null && resetCursorRaw !== "" && resetCursorRaw !== "0" && resetCursorRaw !== "1") {
    return badRequest("resetCursor must be 1, 0, or absent");
  }
  const releasedGuidRaw = url.searchParams.get("releasedGuid");
  let releasedGuid: string | null = null;
  if (releasedGuidRaw !== null && releasedGuidRaw !== "") {
    if (releasedGuidRaw.length > 200) return badRequest("releasedGuid must be at most 200 chars");
    releasedGuid = releasedGuidRaw;
  }
  const db = requireDb(env);
  if (mode === "empty") {
    await seedEmpty(db);
  } else if (mode === "prune-candidates") {
    const countRaw = url.searchParams.get("count");
    const count = countRaw === null || countRaw === "" ? 30 : Number(countRaw);
    if (!Number.isSafeInteger(count) || count < 1 || count > 200) return badRequest("count must be 1..200");
    await seedPruneCandidates(db, count);
  } else if (mode === "first-sync-repair") {
    const guid = url.searchParams.get("guid");
    if (!guid || guid.length > 200) return badRequest("guid is required (max 200 chars) for first-sync-repair");
    await seedDefault(db, false, false, true);
    const now = new Date().toISOString();
    await db.batch([
      syncStateUpsertStatement(db, "first_sync_guids", JSON.stringify([guid]), now),
      // An obviously invalid start forces the producer's repair branch.
      syncStateUpsertStatement(db, "first_sync_started_at", "0", now)
    ]);
  } else {
    await seedDefault(db, mode === "default", cleanupRaw === "1", resetCursorRaw === "1", releasedGuid);
  }
  return jsonResponse({
    ok: true,
    mode,
    cleanupDue: cleanupRaw === "1",
    resetCursor: resetCursorRaw === "1",
    releasedGuid
  });
}

// Every prune-scoped sync_state key, so a window scenario starts from a known
// day counter, cursor, active flag, and lease instead of inheriting the last
// scenario's values.
const PRUNE_STATE_RESET_KEYS = [
  "db_prune_active",
  "db_prune_day",
  "db_prune_deleted_today",
  "db_prune_last_at",
  "db_prune_last_error",
  "db_prune_blocked_full",
  "db_prune_fts_orphans_pending",
  "db_prune_fts_trigram_cursor",
  "db_prune_bigram_cursor",
  "db_prune_candidate_cursor",
  "db_prune_lease"
];

async function seedWindowRoute(url: URL, env: QaEnv): Promise<Response> {
  const stateRaw = url.searchParams.get("state");
  const state = stateRaw === null || stateRaw === "" ? "2" : stateRaw;
  if (state !== "0" && state !== "1" && state !== "2") return badRequest("state must be 0, 1, or 2");
  const activeRaw = url.searchParams.get("active");
  if (activeRaw !== null && activeRaw !== "" && activeRaw !== "0" && activeRaw !== "1") {
    return badRequest("active must be 0, 1, or absent");
  }
  const searchRaw = url.searchParams.get("searchComplete");
  if (searchRaw !== null && searchRaw !== "" && searchRaw !== "0" && searchRaw !== "1") {
    return badRequest("searchComplete must be 0, 1, or absent");
  }
  const candidatesRaw = url.searchParams.get("candidates");
  const candidates = candidatesRaw === null || candidatesRaw === "" ? 0 : Number(candidatesRaw);
  if (!Number.isSafeInteger(candidates) || candidates < 0 || candidates > 200) {
    return badRequest("candidates must be 0..200");
  }
  const updatedAtRaw = url.searchParams.get("updatedAt");
  let updatedAt: string;
  if (updatedAtRaw !== null && updatedAtRaw !== "") {
    const parsed = new Date(updatedAtRaw);
    if (!Number.isFinite(parsed.getTime())) return badRequest("updatedAt must be an ISO timestamp");
    updatedAt = parsed.toISOString();
  } else {
    updatedAt = new Date().toISOString();
  }
  const dropIndex = url.searchParams.get("dropIndex") === "1";
  const leaseHeld = url.searchParams.get("leaseHeld") === "1";
  let leaseToken: string | null = null;
  if (leaseHeld) {
    leaseToken = url.searchParams.get("leaseToken") || `qa-held-lease-${Date.now()}`;
    if (leaseToken.length > 200) return badRequest("leaseToken must be at most 200 chars");
  }
  const db = requireDb(env);
  await seedEmpty(db);
  if (candidates > 0) {
    await seedPruneCandidates(db, candidates);
  } else {
    await seedDefault(db, true, false, true);
  }
  await db.batch(PRUNE_STATE_RESET_KEYS.map((key) => db.prepare("DELETE FROM sync_state WHERE key = ?").bind(key)));
  const statements: D1PreparedStatement[] = [
    syncStateUpsertStatement(db, DB_PRUNE_INDEX_STATE_KEY, state, updatedAt),
    db
      .prepare("UPDATE search_index_state SET complete = ?, updated_at = ? WHERE id = 1")
      .bind(searchRaw === "0" ? 0 : 1, updatedAt)
  ];
  if (activeRaw === "0" || activeRaw === "1") {
    statements.push(syncStateUpsertStatement(db, "db_prune_active", activeRaw, updatedAt));
  }
  await db.batch(statements);
  if (dropIndex) await db.prepare("DROP INDEX IF EXISTS idx_read_states_post_id").run();
  if (leaseToken !== null) {
    let leaseUpdatedAt = updatedAt;
    const leaseUpdatedRaw = url.searchParams.get("leaseUpdatedAt");
    if (leaseUpdatedRaw !== null && leaseUpdatedRaw !== "") {
      const parsed = new Date(leaseUpdatedRaw);
      if (!Number.isFinite(parsed.getTime())) return badRequest("leaseUpdatedAt must be an ISO timestamp");
      leaseUpdatedAt = parsed.toISOString();
    }
    await syncStateUpsertStatement(db, DB_PRUNE_LEASE_KEY, leaseToken, leaseUpdatedAt).run();
  }
  await db.prepare("DELETE FROM sync_state WHERE key = ?").bind(INLINE_TICK_KEY).run();
  return jsonResponse({
    ok: true,
    state,
    updatedAt,
    active: activeRaw === "1",
    searchComplete: searchRaw === "0" ? 0 : 1,
    candidates,
    dropIndex,
    leaseToken
  });
}

type NotifyScenario = "basic" | "attempts" | "matches" | "provider";

function parseNotifyScenario(value: string | null): NotifyScenario | null {
  if (value === null || value === "") return "basic";
  switch (value) {
    case "basic":
    case "attempts":
    case "matches":
    case "provider":
      return value;
    default:
      return null;
  }
}

interface SeededNotify {
  scenario: NotifyScenario;
  postIds: number[];
  subIds: number[];
  cursorPostId: number;
}

async function insertQaPost(db: D1Database, guid: string, title: string, body: string): Promise<number> {
  const now = new Date().toISOString();
  const result = await db
    .prepare(
      "INSERT INTO posts (guid, title, link, content_html, content_text, author, board_key, published_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(guid, title, `https://example.com/${encodeURIComponent(guid)}`, `<p>${body}</p>`, body, "qa", "qa", now, now)
    .run();
  const id = result.meta?.last_row_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error("QA seed failed to insert a post");
  return id;
}

async function seedNotifyScenario(db: D1Database, scenario: NotifyScenario): Promise<SeededNotify> {
  await seedEmpty(db);
  await seedDefault(db, true, false, true);
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT OR IGNORE INTO users (id, username, password_hash, password_salt, created_at, updated_at) VALUES (1, 'qa-notify', 'x', 'x', ?, ?)"
    )
    .bind(now, now)
    .run();
  const provider = scenario === "provider";
  const postCount = scenario === "matches" ? 20 : 1;
  const subCount = scenario === "attempts" ? 11 : scenario === "matches" ? 26 : 1;
  // Disabled channels let the match-unit boundary run without external sends.
  // The provider scenario enables only Brevo with plaintext QA settings.
  const sendEmail = scenario === "matches" ? 0 : 1;
  const sendTelegram = provider || scenario === "matches" ? 0 : 1;
  const stamp = Date.now();
  if (provider) {
    const email = "qa-provider@example.com";
    await db.prepare("UPDATE users SET email = ? WHERE id = 1").bind(email).run();
    await db.batch([
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value, encrypted, updated_at) VALUES (?, ?, ?, ?)").bind("brevo_api_key", "qa-brevo-key", 0, now),
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value, encrypted, updated_at) VALUES (?, ?, ?, ?)").bind("mail_from", email, 0, now),
      db.prepare("INSERT OR REPLACE INTO app_settings (key, value, encrypted, updated_at) VALUES (?, ?, ?, ?)").bind("mail_from_name", "QA Provider", 0, now)
    ]);
  }
  const postIds: number[] = [];
  for (let index = 0; index < postCount; index += 1) {
    postIds.push(await insertQaPost(db, `qa-notify-${stamp}-${index}`, `qa-notify post ${index}`, `qa-notify body ${index}`));
  }
  const subIds: number[] = [];
  for (let index = 0; index < subCount; index += 1) {
    const result = await db
      .prepare(
        "INSERT INTO subscriptions (user_id, pattern, send_email, send_telegram, created_at, updated_at) VALUES (1, 'qa-notify', ?, ?, ?, ?)"
      )
      .bind(sendEmail, sendTelegram, now, now)
      .run();
    const id = result.meta?.last_row_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error("QA seed failed to insert a subscription");
    subIds.push(id);
  }
  const cursorPostId = postIds[0];
  await db.batch([
    syncStateUpsertStatement(db, "notification_cursor_post_id", String(cursorPostId), now),
    syncStateUpsertStatement(db, "notification_cursor_subscription_id", "0", now),
    syncStateUpsertStatement(db, "notification_cursor_channel", "", now)
  ]);
  return { scenario, postIds, subIds, cursorPostId };
}

async function seedBackfillPosts(db: D1Database, count: number): Promise<{ postIds: number[]; guids: string[] }> {
  await seedEmpty(db);
  await seedDefault(db, true, false, true);
  const stamp = Date.now();
  const postIds: number[] = [];
  const guids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const guid = `qa-backfill-${stamp}-${index}`;
    guids.push(guid);
    postIds.push(await insertQaPost(db, guid, `qa backfill ${index}`, `qa backfill body ${index}`));
  }
  await db
    .prepare("UPDATE search_index_state SET last_post_id = 0, complete = 0, updated_at = ? WHERE id = 1")
    .bind(new Date().toISOString())
    .run();
  return { postIds, guids };
}

async function seedNotifyRoute(url: URL, env: QaEnv): Promise<Response> {
  const scenario = parseNotifyScenario(url.searchParams.get("scenario"));
  if (!scenario) return badRequest("scenario must be basic, attempts, matches, or provider");
  const seeded = await seedNotifyScenario(requireDb(env), scenario);
  return jsonResponse({ ok: true, ...seeded });
}

async function seedBackfillRoute(url: URL, env: QaEnv): Promise<Response> {
  const raw = url.searchParams.get("count");
  const count = raw === null || raw === "" ? 5 : Number(raw);
  if (!Number.isSafeInteger(count) || count < 1 || count > 20) return badRequest("count must be 1..20");
  const seeded = await seedBackfillPosts(requireDb(env), count);
  return jsonResponse({ ok: true, count, ...seeded });
}

async function resetSearchRoute(request: Request, env: QaEnv): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    return badRequest(`invalid JSON body: ${messageOf(error)}`);
  }
  if (!isRecord(body)) return badRequest("body must be a JSON object");
  const lastPostId = body.lastPostId;
  const complete = body.complete;
  if (typeof lastPostId !== "number" || !Number.isSafeInteger(lastPostId) || lastPostId < 0) {
    return badRequest("lastPostId must be a non-negative integer");
  }
  if (complete !== 0 && complete !== 1) return badRequest("complete must be 0 or 1");
  const db = requireDb(env);
  const result = await db
    .prepare("UPDATE search_index_state SET last_post_id = ?, complete = ?, updated_at = ? WHERE id = 1")
    .bind(lastPostId, complete, new Date().toISOString())
    .run();
  const after = await db
    .prepare("SELECT last_post_id, complete FROM search_index_state WHERE id = 1")
    .first<{ last_post_id: number; complete: number }>();
  return jsonResponse({
    ok: true,
    changes: result.meta.changes,
    lastPostId: after ? after.last_post_id : null,
    complete: after ? after.complete : null
  });
}

async function probeSync(url: URL, env: QaEnv): Promise<Response> {
  const raw = url.searchParams.get("maxNewPosts");
  let maxNewPosts = 1;
  if (raw !== null && raw !== "") {
    if (!/^\d+$/.test(raw)) return badRequest("maxNewPosts must be a non-negative integer");
    maxNewPosts = Number(raw);
    if (!Number.isSafeInteger(maxNewPosts)) return badRequest("maxNewPosts is out of range");
  }
  const cutRaw = url.searchParams.get("cut");
  let abcdCut: AbcdCutC2Side | undefined;
  if (cutRaw !== null && cutRaw !== "") {
    const parsed = parsePrefixCut(cutRaw);
    if (!parsed) return badRequest("cut must be a C-family prefix cut");
    abcdCut = parsed;
  }
  const result = await safeSyncRss(env, {
    maxNewPosts,
    searchComplete: 1,
    firstSyncDone: true,
    ...(abcdCut === undefined ? {} : { abcdCut })
  });
  return jsonResponse(result);
}

async function indexStatus(url: URL, env: QaEnv): Promise<Response> {
  const raw = url.searchParams.get("guids");
  if (raw === null) return badRequest("guids is required");
  const guids = raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (guids.length === 0 || guids.length > 20) return badRequest("guids must contain 1..20 non-empty GUIDs");
  if (new Set(guids).size !== guids.length) return badRequest("guids must not contain duplicates");
  if (guids.some((guid) => guid.length > 200)) return badRequest("each guid must be <= 200 chars");
  const db = requireDb(env);
  const placeholders = guids.map(() => "?").join(",");
  const result = await db
    .prepare(
      `SELECT p.id, p.guid,
              EXISTS(SELECT 1 FROM posts_search_trigram t WHERE t.rowid = p.id) AS has_tri,
              EXISTS(SELECT 1 FROM posts_search_bigrams b WHERE b.rowid = p.id) AS has_bi
       FROM posts p
       WHERE p.guid IN (${placeholders})
       ORDER BY p.id`
    )
    .bind(...guids)
    .all<{ id: number; guid: string; has_tri: number; has_bi: number }>();
  return jsonResponse({
    ok: true,
    rows: result.results.map((row) => ({
      id: row.id,
      guid: row.guid,
      hasTri: row.has_tri,
      hasBi: row.has_bi
    }))
  });
}

function stageDictionary(): Response {
  return jsonResponse({ ok: true, ...abcdStageDictionaryInfo(), ids: ABCD_STAGE_IDS });
}

function ingestChunk(guid: string): string {
  const safe = guid.replace(/[<>&"]/g, "");
  return (
    `<item><guid isPermaLink="false">${safe}</guid><title>QA ingest ${safe}</title>` +
    `<link>https://example.com/${encodeURIComponent(safe)}</link>` +
    `<description>QA ingest body</description>` +
    `<pubDate>Wed, 04 Dec 2024 00:00:00 GMT</pubDate><author>qa</author></item>`
  );
}

async function queueSendPartial(env: QaEnv): Promise<Response> {
  // 101 tiny messages force two sendBatch groups (100 + 1). The QA queue fails
  // before the second group, proving the first group is preserved and the
  // failure is surfaced without pretending the whole send succeeded.
  const messages: IngestMessageV1[] = Array.from({ length: 101 }, (_value, index) => ({
    v: 1,
    kind: "rss-ingest",
    syncRunId: "qa-partial-send",
    source: "cron",
    feedUrl: env.RSS_URL ?? "https://rss.nodeseek.com/",
    firstSyncCandidate: false,
    maxNewPosts: null,
    items: [{ guid: `qa-partial-${index}`, chunk: ingestChunk(`qa-partial-${index}`) }],
    enqueuedAt: new Date(0).toISOString()
  }));
  const queue = new QaQueue(100);
  const spanAttributes: SpanAttribute[] = [];
  const tracing = new QaTracing(spanAttributes);
  const recorder = createAbcdStageRecorder(tracing.getActiveSpan());
  const stage: AbcdStageFn | undefined = recorder ? (id) => { recorder.mark(id); } : undefined;
  const sendEnv: QaEnv = { ...env, INGEST_QUEUE: queue };
  let error: string | null = null;
  try {
    await sendMessages(sendEnv, messages, stage);
  } catch (caught) {
    error = messageOf(caught);
  }
  recorder?.flush();
  return jsonResponse({ ok: error === null, sent: queue.sent.length, error, spanAttributes });
}

async function queueProduce(url: URL, env: QaEnv): Promise<Response> {
  const raw = url.searchParams.get("itemsPerMessage");
  const itemsPerMessage = raw === null || raw === "" ? "5" : raw;
  if (itemsPerMessage !== "1" && itemsPerMessage !== "3" && itemsPerMessage !== "5") {
    return badRequest("itemsPerMessage must be 1, 3, or 5");
  }
  const maxRaw = url.searchParams.get("maxNewPosts");
  let maxNewPosts: number | undefined;
  if (maxRaw !== null && maxRaw !== "") {
    if (!/^\d+$/.test(maxRaw)) return badRequest("maxNewPosts must be a non-negative integer");
    maxNewPosts = Number(maxRaw);
    if (!Number.isSafeInteger(maxNewPosts)) return badRequest("maxNewPosts is out of range");
  }
  const failAfterRaw = url.searchParams.get("failSendAfter");
  let failSendAfter: number | undefined;
  if (failAfterRaw !== null && failAfterRaw !== "") {
    if (!/^\d+$/.test(failAfterRaw)) return badRequest("failSendAfter must be a non-negative integer");
    failSendAfter = Number(failAfterRaw);
    if (!Number.isSafeInteger(failSendAfter)) return badRequest("failSendAfter is out of range");
  }
  const db = requireDb(env);
  const queue = new QaQueue(failSendAfter);
  const spanAttributes: SpanAttribute[] = [];
  const tracing = new QaTracing(spanAttributes);
  const queueTag = getAbcdQueueObservationTag("queue", env.ABCD_EXPERIMENT);
  if (queueTag !== undefined) annotateAbcdExperiment(tracing.getActiveSpan(), queueTag);
  const recorder = createAbcdStageRecorder(tracing.getActiveSpan());
  const stage: AbcdStageFn | undefined = recorder ? (id) => { recorder.mark(id); } : undefined;
  const prodEnv: QaEnv = {
    ...env,
    DB: db,
    INGEST_QUEUE: queue,
    INGEST_ITEMS_PER_MESSAGE: itemsPerMessage
  };
  let result: Awaited<ReturnType<typeof enqueueRss>> | null = null;
  let error: string | null = null;
  try {
    result = await enqueueRss(prodEnv, {
      ...(maxNewPosts === undefined ? {} : { maxNewPosts }),
      ...(stage === undefined ? {} : { stage })
    });
  } catch (caught) {
    error = messageOf(caught);
  }
  recorder?.flush();
  return jsonResponse({
    ok: error === null,
    spanAttributes,
    messages: queue.sent.map((message) => message.items.length),
    result: result === null
      ? null
      : {
          ok: result.ok,
          firstSync: result.firstSync,
          strategy: result.strategy ?? null,
          timings: result.timings ?? null
        },
    error
  });
}

type ConsumeMode = "valid" | "missing-field" | "invalid-empty";

function parseConsumeMode(value: string | null): ConsumeMode | null {
  if (value === null || value === "") return "valid";
  switch (value) {
    case "valid":
    case "missing-field":
    case "invalid-empty":
      return value;
    default:
      return null;
  }
}

function missingFieldChunk(guid: string): string {
  const safe = guid.replace(/[<>&"]/g, "");
  return (
    `<item><guid isPermaLink="false">${safe}</guid>` +
    `<description>QA ingest body without title or link</description>` +
    `<pubDate>Wed, 04 Dec 2024 00:00:00 GMT</pubDate><author>qa</author></item>`
  );
}

async function queueConsume(request: Request, env: QaEnv): Promise<Response> {
  const url = new URL(request.url);
  const mode = parseConsumeMode(url.searchParams.get("mode"));
  if (!mode) return badRequest("mode must be valid, missing-field, or invalid-empty");
  const fail = parseFail(url.searchParams.get("fail"));
  if (fail === null) return badRequest("fail must be dedupe-once, fts-once, posts-once, release-once, fts-repair-once, fts-prepare-once, pushlog-once, or absent");
  let body: unknown;
  try {
    body = await request.json();
  } catch (caught) {
    return badRequest(`invalid JSON body: ${messageOf(caught)}`);
  }
  if (!isRecord(body)) return badRequest("body must be a JSON object");
  const guid = body.guid;
  if (typeof guid !== "string" || guid.length === 0 || guid.length > 200) {
    return badRequest("guid must be a non-empty string of at most 200 chars");
  }
  const chunk = mode === "missing-field" ? missingFieldChunk(guid) : ingestChunk(guid);
  const built = buildIngestMessages([{ guid, chunk }], {
    syncRunId: `qa-consume-${Date.now()}`,
    feedUrl: env.RSS_URL ?? "https://rss.nodeseek.com/",
    maxItems: 1
  });
  const builtMessage = built.messages[0];
  if (builtMessage === undefined) return badRequest("failed to build an ingest message");
  // An empty items array keeps the envelope type valid while failing the
  // consumer's structural validator, proving the validate-only path.
  const messageBody: IngestMessageV1 = mode === "invalid-empty" ? { ...builtMessage, items: [] } : builtMessage;
  const spanAttributes: SpanAttribute[] = [];
  const tracing = new QaTracing(spanAttributes);
  const acked: string[] = [];
  const retried: string[] = [];
  const messages: Message<IngestMessageV1>[] = [
    {
      id: `qa-${guid}`,
      timestamp: new Date(),
      body: messageBody,
      attempts: 1,
      ack(): void {
        acked.push(guid);
      },
      retry(): void {
        retried.push(guid);
      }
    }
  ];
  const batch: MessageBatch<IngestMessageV1> = {
    messages,
    queue: "qa-consume",
    metadata: { metrics: { backlogCount: messages.length, backlogBytes: 0 } },
    retryAll(): void {
      for (const message of messages) retried.push(message.body.items[0]?.guid ?? "");
    },
    ackAll(): void {
      for (const message of messages) acked.push(message.body.items[0]?.guid ?? "");
    }
  };
  const fakeCtx: ExecutionContext = {
    props: undefined,
    waitUntil(_promise: Promise<unknown>): void {
      return;
    },
    passThroughOnException(): void {
      return;
    },
    tracing
  };
  const recorder = fail === undefined ? null : new QaD1Recorder(fail);
  const consumeEnv: QaEnv = recorder ? { ...env, DB: new QaDb(requireDb(env), recorder) } : env;
  let error: string | null = null;
  try {
    await realWorker.queue(batch, consumeEnv, fakeCtx);
  } catch (caught) {
    error = messageOf(caught);
  }
  return jsonResponse({
    ok: error === null,
    spanAttributes,
    acked,
    retried,
    error,
    faults: recorder ? recorder.faults : { matched: 0, injected: 0 }
  });
}

function windowClock(): Date {
  const now = new Date();
  now.setUTCHours(23, 35, 0, 0);
  return now;
}

function utcDayBase(now: Date): Date {
  const base = new Date(now.getTime());
  base.setUTCHours(0, 0, 0, 0);
  return base;
}

function atUtc(base: Date, hours: number, minutes: number, seconds = 0, ms = 0): string {
  const value = new Date(base.getTime());
  value.setUTCHours(hours, minutes, seconds, ms);
  return value.toISOString();
}

// Builds the deterministic `ScheduledOptions.now` closure for a round. Times
// anchor to the dispatch day so same-day seed timestamps stay valid.
function buildClock(round: RoundParams): ClockState | null {
  if (round.clockIso) {
    const iso = round.clockIso;
    return { now: () => new Date(iso), flipMidnight: () => undefined };
  }
  const mode = round.clockMode;
  if (!mode) return null;
  const base = utcDayBase(new Date());
  const windowIso = atUtc(base, 23, 35);
  if (mode === "window-then-midnight") {
    const midnightIso = atUtc(base, 0, 0);
    let midnight = false;
    return {
      now: () => new Date(midnight ? midnightIso : windowIso),
      flipMidnight: () => {
        midnight = true;
      }
    };
  }
  const fixed: Record<Exclude<ClockMode, "window-then-midnight">, string> = {
    outside: atUtc(base, 12, 0),
    window: windowIso,
    "boundary-232959": atUtc(base, 23, 29, 59, 999),
    "boundary-2330": atUtc(base, 23, 30),
    "boundary-0000": atUtc(base, 0, 0)
  };
  const iso = fixed[mode];
  return { now: () => new Date(iso), flipMidnight: () => undefined };
}

async function pruneNow(env: QaEnv): Promise<Response> {
  const db = requireDb(env);
  const spanAttributes: SpanAttribute[] = [];
  const tracing = new QaTracing(spanAttributes);
  const recorder = createAbcdStageRecorder(tracing.getActiveSpan());
  const stage: AbcdStageFn | undefined = recorder ? (id) => { recorder.mark(id); } : undefined;
  const before = await db.prepare("SELECT COUNT(*) AS n FROM posts").first<{ n: number }>();
  let result: Awaited<ReturnType<typeof pruneOldPostsBySize>> | null = null;
  let error: string | null = null;
  try {
    result = await pruneOldPostsBySize(env, {
      paidPlan: false,
      limitMb: 0,
      indexVerified: true,
      now: windowClock,
      ...(stage === undefined ? {} : { stage })
    });
  } catch (caught) {
    error = messageOf(caught);
  }
  recorder?.flush();
  const after = await db.prepare("SELECT COUNT(*) AS n FROM posts").first<{ n: number }>();
  return jsonResponse({
    ok: error === null,
    spanAttributes,
    result,
    postsBefore: before ? before.n : null,
    postsAfter: after ? after.n : null,
    error
  });
}

async function indexBuild(env: QaEnv): Promise<Response> {
  const db = requireDb(env);
  const token = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO sync_state (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at"
    )
    .bind(DB_PRUNE_INDEX_STATE_KEY, token)
    .run();
  const spanAttributes: SpanAttribute[] = [];
  const tracing = new QaTracing(spanAttributes);
  const recorder = createAbcdStageRecorder(tracing.getActiveSpan());
  const stage: AbcdStageFn | undefined = recorder ? (id) => { recorder.mark(id); } : undefined;
  let result: Awaited<ReturnType<typeof buildAndVerifyReadStatesIndex>> | null = null;
  let error: string | null = null;
  try {
    result = await buildAndVerifyReadStatesIndex(env, token, undefined, windowClock(), stage);
  } catch (caught) {
    error = messageOf(caught);
  }
  recorder?.flush();
  return jsonResponse({ ok: error === null, spanAttributes, result, error });
}

async function handleControl(request: Request, env: QaEnv, url: URL): Promise<Response> {
  if (!authorized(url, env)) return jsonResponse({ ok: false, error: "forbidden" }, 403);
  try {
    switch (url.pathname) {
      case "/__qa/begin":
        if (request.method !== "GET") return methodNotAllowed();
        return await beginRound(url, env);
      case "/__qa/clear-gate":
        if (request.method !== "GET") return methodNotAllowed();
        return await clearGate(env);
      case "/__qa/snapshot":
        if (request.method !== "GET") return methodNotAllowed();
        return await controlSnapshot(env);
      case "/__qa/seed":
        if (request.method !== "GET") return methodNotAllowed();
        return await seedRoute(url, env);
      case "/__qa/seed-window":
        if (request.method !== "GET") return methodNotAllowed();
        return await seedWindowRoute(url, env);
      case "/__qa/seed-notify":
        if (request.method !== "GET") return methodNotAllowed();
        return await seedNotifyRoute(url, env);
      case "/__qa/seed-backfill":
        if (request.method !== "GET") return methodNotAllowed();
        return await seedBackfillRoute(url, env);
      case "/__qa/reset-search":
        if (request.method !== "POST") return methodNotAllowed();
        return await resetSearchRoute(request, env);
      case "/__qa/probe-sync":
        if (request.method !== "GET") return methodNotAllowed();
        return await probeSync(url, env);
      case "/__qa/index-status":
        if (request.method !== "GET") return methodNotAllowed();
        return await indexStatus(url, env);
      case "/__qa/stage-dict":
        if (request.method !== "GET") return methodNotAllowed();
        return stageDictionary();
      case "/__qa/queue-produce":
        if (request.method !== "GET") return methodNotAllowed();
        return await queueProduce(url, env);
      case "/__qa/queue-send-partial":
        if (request.method !== "GET") return methodNotAllowed();
        return await queueSendPartial(env);
      case "/__qa/queue-consume":
        if (request.method !== "POST") return methodNotAllowed();
        return await queueConsume(request, env);
      case "/__qa/prune":
        if (request.method !== "GET") return methodNotAllowed();
        return await pruneNow(env);
      case "/__qa/index-build":
        if (request.method !== "GET") return methodNotAllowed();
        return await indexBuild(env);
      default:
        return jsonResponse({ ok: false, error: "unknown control route" }, 404);
    }
  } catch (error) {
    return jsonResponse({ ok: false, error: messageOf(error) }, 500);
  }
}

// ---------------------------------------------------------------------------
// Receipt delivery
// ---------------------------------------------------------------------------

async function postReceipt(env: QaEnv, receipt: QaReceipt): Promise<void> {
  const origin = env.QA_FIXTURE_ORIGIN;
  if (!origin) throw new Error("QA_FIXTURE_ORIGIN is not configured");
  const token = env.QA_RUN_TOKEN;
  if (!token) throw new Error("QA_RUN_TOKEN is not configured");
  const endpoint = `${origin.replace(/\/+$/, "")}/receipt?token=${encodeURIComponent(token)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(receipt)
  });
  await response.text();
  if (!response.ok) throw new Error(`QA receipt rejected with HTTP ${response.status}`);
}

// ---------------------------------------------------------------------------
// Worker entry
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: QaEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/__qa/")) return handleControl(request, env, url);
    return realWorker.fetch(request, env, ctx);
  },

  async scheduled(event: ScheduledEvent, env: QaEnv, ctx: ExecutionContext): Promise<void> {
    const round = currentRound;
    if (!round) throw new Error("QA round not configured: call GET /__qa/begin before dispatching");

    const counter: DrawCounter = { calls: 0 };
    const ingestMode = env.INGEST_MODE === "queue" ? "queue" : "inline";
    const version = getAbcdVersion(ingestMode, env.ABCD_EXPERIMENT);
    const clock = buildClock(round);

    const useProxy =
      round.logD1 ||
      round.fail !== undefined ||
      env.QA_D1_LOG === "1" ||
      round.fakeSizeBytes !== undefined ||
      round.clockMode === "window-then-midnight";
    const recorder = useProxy
      ? new QaD1Recorder(round.fail, {
          ...(round.fakeSizeBytes === undefined ? {} : { fakeSizeBytes: round.fakeSizeBytes }),
          ...(clock === null ? {} : { onPruneDeleteBatch: () => clock.flipMidnight() })
        })
      : null;
    const baseDb = requireDb(env);
    const queue = round.queueRound ? new QaQueue() : null;
    let roundEnv: Env = recorder ? { ...env, DB: new QaDb(baseDb, recorder) } : env;
    if (queue) roundEnv = { ...roundEnv, INGEST_QUEUE: queue };

    const waitUntilPromises: Promise<unknown>[] = [];
    const spanAttributes: SpanAttribute[] = [];
    const tracing = new QaTracing(spanAttributes);
    const fakeCtx: ExecutionContext = {
      props: undefined,
      waitUntil(promise: Promise<unknown>): void {
        waitUntilPromises.push(promise);
        ctx.waitUntil(promise);
      },
      passThroughOnException(): void {
        ctx.passThroughOnException();
      },
      tracing
    };

    let draw: ((length: number) => Uint8Array) | undefined;
    if (round.probe) {
      draw = createProbeDraw(counter);
    } else if (!round.off && round.cut) {
      draw = version ? createForcedDraw(round.cut, version, counter) : createProbeDraw(counter);
    }
    const options: ScheduledOptions | undefined =
      draw || clock
        ? {
            ...(draw === undefined ? {} : { drawCutBytes: draw }),
            ...(clock === null ? {} : { now: () => clock.now() })
          }
        : undefined;

    let handlerError: Error | null = null;
    let drain: DrainResult;
    const originalRandom = Math.random;
    const fixedRandom = round.randomValue;
    if (fixedRandom !== undefined) Math.random = () => fixedRandom;
    const originalFetch = globalThis.fetch;
    let fetchPatched = false;
    if (round.providerFail) {
      // Local provider failure only: never reaches the real Brevo/Telegram
      // endpoints, and is restored before the receipt POST.
      globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
        const input = args[0];
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith("https://api.brevo.com/") || url.startsWith("https://api.telegram.org/")) {
          return Promise.resolve(new Response("qa provider 503", { status: 503 }));
        }
        return originalFetch(...args);
      }) as typeof fetch;
      fetchPatched = true;
    }
    try {
      try {
        const eventForRun = {
          cron: event.cron,
          scheduledTime: round.qaScheduledTime ?? QA_DEFAULT_SCHEDULED_TIME
        } as unknown as ScheduledEvent;
        await runScheduled(eventForRun, roundEnv, fakeCtx, options);
      } catch (error) {
        handlerError = toError(error);
      }
      drain = await drainWaitUntil(waitUntilPromises);
    } finally {
      if (fetchPatched) globalThis.fetch = originalFetch;
      Math.random = originalRandom;
    }

    const marker: QaMarker = {
      roundId: round.roundId,
      cron: event.cron,
      scheduledTime: event.scheduledTime,
      drawCalls: counter.calls,
      drained: drain.ok
    };

    let controlError: string | null = null;
    let markerValue: QaMarker | null = marker;
    let snapshot: BoundedSnapshot | null = null;
    try {
      await upsertSyncState(baseDb, QA_MARKER_KEY, JSON.stringify(marker));
      snapshot = await readBoundedSnapshot(baseDb);
      markerValue = snapshot.marker;
    } catch (error) {
      controlError = messageOf(error);
    }

    const receipt: QaReceipt = {
      roundId: round.roundId,
      cron: event.cron,
      role: resolveCronRole(event.cron),
      scheduledTime: event.scheduledTime,
      drawCalls: counter.calls,
      version: version ?? null,
      queueObservation: round.queueObservation,
      queueSent: queue ? queue.sent.map((message) => message.items.length) : [],
      spanAttributes,
      d1Ops: recorder ? recorder.ops : [],
      d1Faults: recorder ? recorder.faults : { matched: 0, injected: 0 },
      drained: drain.ok,
      drain,
      marker: markerValue,
      snapshot,
      handlerError: handlerError ? handlerError.message : null,
      controlError
    };

    await postReceipt(env, receipt);
    if (handlerError) throw handlerError;
  }
};
