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

async function seedDefault(group) {
  const result = await control(group, "/__qa/seed", { mode: "default" });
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
  const batches = ops.filter((op) => op.op === "batch");
  expect(
    batches.length === 0,
    `${round.roundId} unexpected batch write(s): ${truncate(JSON.stringify(batches.map((batch) => batch.statements)), 400)}`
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
    expect(
      runs.some((op) => normalizeSql(op.sql).includes("WHERE SYNC_STATE.VALUE = ''")),
      `${round.roundId} B missing lease acquire`
    );
    expect(
      runs.some((op) => normalizeSql(op.sql).startsWith("DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?")),
      `${round.roundId} B missing lease release`
    );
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
    duplicateReceipt = false
  } = options;
  expect(typeof roundId === "string" && roundId.length > 0, "roundId is required");
  expect(off || typeof cut === "string", `round ${roundId} needs cut or off=1`);

  setFixtureRound(roundId, fixtureMode);
  const waiter = registerReceiptWaiter(roundId);
  const beginParams = { round: roundId };
  if (off) beginParams.off = "1";
  else beginParams.cut = cut;
  if (probe || off) beginParams.probe = "1";
  if (randomValue !== undefined) beginParams.random = String(randomValue);
  if (fail) beginParams.fail = fail;
  if (log !== undefined) beginParams.log = log ? "1" : "0";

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
  } else {
    expect(begin.body && begin.body.cut === cut, `begin response cut ${begin.body && begin.body.cut} != ${cut}`);
    expect(begin.body.probe === probe, `begin response probe ${begin.body && begin.body.probe} != ${probe}`);
  }
  expect(begin.body && begin.body.random === (randomValue ?? null), `begin response random ${begin.body && begin.body.random} != ${randomValue ?? null}`);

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
    cut: cut ?? null,
    probe: probe || off,
    randomValue: randomValue ?? null,
    duplicateStatus,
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
  if (round.receipt && (round.off || !round.probe)) {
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
    const args = op.syncArgs ?? [];
    const statementArgs = (op.statements ?? []).flatMap((statement) => statement.syncArgs ?? []);
    if (args.includes("db_prune_lease") || statementArgs.includes("db_prune_lease")) {
      entries.push({ op, index });
    }
  });
  return entries;
}

function assertLeaseLifecycle(round) {
  const entries = leaseEntries(round.receipt.d1Ops);
  if (entries.length === 0) return false;
  const release = entries
    .filter((entry) => normalizeSql(entry.op.sql).startsWith("DELETE FROM SYNC_STATE WHERE KEY = ? AND VALUE = ?"))
    .pop();
  expect(release, `${round.roundId} acquired a lease but has no conditional release`);
  expect(release.op.changes === 1, `${round.roundId} lease release changes ${release.op.changes} != 1`);
  expect(release.index === entries[entries.length - 1].index, `${round.roundId} lease release is not the last lease write`);
  const lastBusiness = round.receipt.d1Ops.reduce((last, op, index) => {
    const sql = `${normalizeSql(op.sql)} ${(op.statements ?? []).map((statement) => normalizeSql(statement.sql)).join(" ")}`;
    return /INSERT OR IGNORE INTO POSTS|POSTS_SEARCH|UPDATE SEARCH_INDEX_STATE/.test(sql) ? index : last;
  }, -1);
  if (lastBusiness >= 0) {
    expect(release.index > lastBusiness, `${round.roundId} lease released before the last background business write`);
  }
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
      cut: "A",
      fixtureMode: "ok",
      log: true,
      probe: true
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
      randomValue: 1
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
      randomValue: 1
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
  const round = recordRound(
    ctx,
    await runRound(group, {
      roundId: `duplicate-selftest-${RUN_STAMP}`,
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

async function runFullStage() {
  await startFixture().catch((error) => {
    throw blockedError(`fixture server failed: ${messageOf(error)}`);
  });
  await runGateScenarios();
  await runMatrixScenarios();
  await runRepairScenario();
}

const STAGES = {
  gate: runGateStage,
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
  if (fixture.duplicates.length > 0) {
    scenarios.push({
      name: "fixture:duplicate-receipts",
      status: "FAIL",
      roundId: fixture.duplicates.join(","),
      evidencePath: null,
      ms: 0,
      error: `duplicate receipts: ${fixture.duplicates.join(",")}`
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
