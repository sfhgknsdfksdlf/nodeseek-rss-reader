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
import { getAbcdVersion } from "../../src/abcd-experiment";
import type { AbcdCut } from "../../src/abcd-experiment";
import { resolveCronRole } from "../../src/cron-role";
import { INLINE_TICK_KEY } from "../../src/inline-gate";
import { DB_PRUNE_LEASE_KEY } from "../../src/prune";
import type { Env } from "../../src/types";

// QA-only vars. They are supplied by the harness-generated local config and
// must never be added to the deployed Worker env.
interface QaEnv extends Env {
  QA_RUN_TOKEN?: string;
  QA_FIXTURE_ORIGIN?: string;
  QA_D1_LOG?: string;
}

type D1FailKind = "dedupe-once" | "fts-once" | "posts-once";

interface RoundParams {
  roundId: string;
  cut: AbcdCut | undefined;
  fail: D1FailKind | undefined;
  logD1: boolean;
  off: boolean;
  probe: boolean;
  randomValue?: number;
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

const V1_CUT_BYTES: Partial<Record<AbcdCut, number>> = { A: 0, B: 1, C: 2, D: 3 };
const V2_CUT_BYTES: Record<AbcdCut, number> = { A: 0, B: 1, C2: 2, C: 3, D: 4, D_no_fts: 5 };
const V1_CUTS: ReadonlySet<AbcdCut> = new Set(["A", "B", "C", "D"]);
const V2_CUTS: ReadonlySet<AbcdCut> = new Set(["A", "B", "C2", "C", "D", "D_no_fts"]);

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

function parseFail(value: string | null): D1FailKind | null | undefined {
  if (value === null || value === "") return undefined;
  switch (value) {
    case "dedupe-once":
    case "fts-once":
    case "posts-once":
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

// ---------------------------------------------------------------------------
// Forced cut sampling
// ---------------------------------------------------------------------------

function createForcedDraw(cut: AbcdCut, version: "1" | "2", counter: DrawCounter): (length: number) => Uint8Array {
  return (length: number): Uint8Array => {
    counter.calls += 1;
    const expected = version === "1" ? 1 : 4;
    if (length !== expected) {
      throw new Error(`QA forced draw expected ${expected} bytes for v${version}, got ${length}`);
    }
    const byte = version === "1" ? V1_CUT_BYTES[cut] : V2_CUT_BYTES[cut];
    if (byte === undefined) {
      throw new Error(`QA forced cut ${cut} is not valid for v${version}`);
    }
    if (version === "1") return new Uint8Array([byte]);
    return new Uint8Array([byte, 0, 0, 0]);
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
  private nextOpId = 1;
  private nextLeaseAlias = 1;
  private injected = false;

  constructor(fail: D1FailKind | undefined) {
    this.fail = fail;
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

  batchFault(metas: readonly StatementMeta[]): Error | null {
    if (this.fail !== "fts-once" && this.fail !== "posts-once") return null;
    const present =
      this.fail === "fts-once"
        ? metas.some((meta) => meta.normalizedSql.includes(FTS_INSERT_MARKER))
        : metas.some((meta) => containsPostsInsert(meta.normalizedSql));
    if (!present) return null;
    this.faults.matched += 1;
    return this.inject(this.fail);
  }

  private inject(kind: D1FailKind): Error | null {
    if (this.injected) return null;
    this.injected = true;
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
      const result = await this.real.run<T>();
      entry.changes = changesOf(result);
      return result;
    } catch (error) {
      entry.error = messageOf(error);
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
      const realStatements = statements.map((statement) => this.recorder.realOf(statement));
      const results = await this.realDb.batch<T>(realStatements);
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

async function seedDefault(db: D1Database, firstSyncDone: boolean): Promise<void> {
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    firstSyncDone
      ? syncStateUpsertStatement(db, "first_sync_done", "1", now)
      : db.prepare("DELETE FROM sync_state WHERE key = ?").bind("first_sync_done"),
    syncStateUpsertStatement(db, "db_prune_index_state", "2", now),
    syncStateUpsertStatement(db, "last_cleanup_at", now, now),
    db
      .prepare(
        "INSERT INTO search_index_state (id, last_post_id, complete, updated_at) VALUES (1, 0, 1, ?) ON CONFLICT(id) DO UPDATE SET last_post_id = excluded.last_post_id, complete = excluded.complete, updated_at = excluded.updated_at"
      )
      .bind(now),
    db.prepare("DELETE FROM sync_state WHERE key = ?").bind(INLINE_TICK_KEY),
    db.prepare("DELETE FROM sync_state WHERE key = ?").bind(DB_PRUNE_LEASE_KEY),
    db.prepare("DELETE FROM push_logs"),
    db.prepare("DELETE FROM subscriptions")
  ];
  await db.batch(statements);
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
  const rawVersion = env.ABCD_EXPERIMENT;
  const version: "1" | "2" | undefined = rawVersion === "1" ? "1" : rawVersion === "2" ? "2" : undefined;
  const cutRaw = url.searchParams.get("cut");
  if (off) {
    if (cutRaw !== null) return badRequest("cut is mutually exclusive with off=1");
    if (version !== undefined) return badRequest('off=1 requires ABCD_EXPERIMENT to be off (not "1" or "2")');
    const fail = parseFail(url.searchParams.get("fail"));
    if (fail === null) return badRequest("fail must be dedupe-once, fts-once, posts-once, or absent");
    const logD1 = parseLog(url.searchParams.get("log"));
    if (logD1 === null) return badRequest("log must be 1, 0, or absent");
    currentRound = { roundId, cut: undefined, fail, logD1, off: true, probe: true, randomValue };
    return jsonResponse({ ok: true, round: roundId, cut: null, version: null, off: true, probe: true, random: randomValue ?? null });
  }
  if (!version) return badRequest('ABCD_EXPERIMENT must be exact "1" or "2" to begin a round');
  const cut = parseCut(cutRaw);
  if (!cut) return badRequest("cut is required and must be one of A,B,C2,C,D,D_no_fts");
  const allowed = version === "1" ? V1_CUTS : V2_CUTS;
  if (!allowed.has(cut)) return badRequest(`cut ${cut} is not valid for ABCD_EXPERIMENT=${version}`);
  const fail = parseFail(url.searchParams.get("fail"));
  if (fail === null) return badRequest("fail must be dedupe-once, fts-once, posts-once, or absent");
  const logD1 = parseLog(url.searchParams.get("log"));
  if (logD1 === null) return badRequest("log must be 1, 0, or absent");
  currentRound = { roundId, cut, fail, logD1, off: false, probe, randomValue };
  return jsonResponse({ ok: true, round: roundId, cut, version, probe, random: randomValue ?? null });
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
  const [markerRow, lastSyncRow, postsRow, maxPostRow, searchRow, ftsResult, leaseRow, tickRow, cursorRows, pushRow] = await Promise.all([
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
    db.prepare("SELECT COUNT(*) AS n FROM push_logs").first<{ n: number }>()
  ]);
  const cursor = new Map(cursorRows.results.map((row) => [row.key, row.value]));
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
    lease: leaseRow ? leaseRow.value : null
  };
  return jsonResponse(snapshot);
}

async function seedRoute(url: URL, env: QaEnv): Promise<Response> {
  const modeRaw = url.searchParams.get("mode");
  const mode = modeRaw === null || modeRaw === "" ? "default" : modeRaw;
  if (mode !== "default" && mode !== "first-sync" && mode !== "empty") {
    return badRequest("mode must be default, first-sync, or empty");
  }
  const db = requireDb(env);
  if (mode === "empty") await seedEmpty(db);
  else await seedDefault(db, mode === "default");
  return jsonResponse({ ok: true, mode });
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
  let abcdCut: "C" | "C2" | undefined;
  if (cutRaw !== null && cutRaw !== "") {
    if (cutRaw !== "C" && cutRaw !== "C2") return badRequest("cut must be C or C2");
    abcdCut = cutRaw;
  }
  const result = await safeSyncRss(env, {
    maxNewPosts,
    searchComplete: 1,
    firstSyncDone: true,
    ...(abcdCut === undefined ? {} : { abcdCut })
  });
  return jsonResponse({
    ok: result.ok,
    inserted: result.inserted,
    indexFailureCount: result.timings ? result.timings.indexFailureCount ?? 0 : 0,
    timings: result.timings ?? null,
    cpu: result.cpu ?? null,
    abcdCut: result.abcdCut ?? null,
    error: result.error ?? null
  });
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
      case "/__qa/reset-search":
        if (request.method !== "POST") return methodNotAllowed();
        return await resetSearchRoute(request, env);
      case "/__qa/probe-sync":
        if (request.method !== "GET") return methodNotAllowed();
        return await probeSync(url, env);
      case "/__qa/index-status":
        if (request.method !== "GET") return methodNotAllowed();
        return await indexStatus(url, env);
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

    const useProxy = round.logD1 || round.fail !== undefined || env.QA_D1_LOG === "1";
    const recorder = useProxy ? new QaD1Recorder(round.fail) : null;
    const baseDb = requireDb(env);
    const roundEnv: Env = recorder ? { ...env, DB: new QaDb(baseDb, recorder) } : env;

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
    const options: ScheduledOptions | undefined = draw ? { drawCutBytes: draw } : undefined;

    let handlerError: Error | null = null;
    let drain: DrainResult;
    const originalRandom = Math.random;
    const fixedRandom = round.randomValue;
    if (fixedRandom !== undefined) Math.random = () => fixedRandom;
    try {
      try {
        await runScheduled(event, roundEnv, fakeCtx, options);
      } catch (error) {
        handlerError = toError(error);
      }
      drain = await drainWaitUntil(waitUntilPromises);
    } finally {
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
