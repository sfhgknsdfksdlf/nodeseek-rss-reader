import { currentUser, login, logout, register } from "./auth";
import { cleanupOldData } from "./cleanup";
import { readMergedPreflight } from "./cron-preflight";
import type { CronPreflight } from "./cron-preflight";
import { PREFLIGHT_QUERY_CEILING, estimatePrefixQueries } from "./cron-prefix";
import { resolveCronRole } from "./cron-role";
import { all, json, readJson } from "./db";
import {
  DB_PRUNE_CLAIM_QUERY_RESERVE,
  DB_PRUNE_DEFAULT_LIMIT_MB,
  DB_PRUNE_INDEX_STATE_KEY,
  D1_FIVE_POST_MARGIN_MB,
  D1_FREE_MAX_CAPACITY_MB,
  D1_PAID_MAX_CAPACITY_MB,
  buildAndVerifyReadStatesIndex,
  canClaimIndexBuild,
  claimAbortsNormalWork,
  claimIndexBuild,
  decideMaxNewPosts,
  decodeIndexSnapshot,
  isDailyWriteQuotaError,
  isIndexDay,
  pruneThresholds,
  readCronState,
  readDatabaseSizeBytes,
  readPruneSettings,
  recoverIndexState
} from "./prune";
import type { CronStateSnapshot } from "./prune";
import { D1_QUERY_LIMIT, DB_PRUNE_FINAL_QUERY_RESERVE, budgetRemaining, createQueryBudget } from "./query-budget";
import { queryPosts } from "./posts";
import { renderHome } from "./render";
import { createRunContext, emitRunLog, noteFirstInIsolate, shouldForceCronTiming, shouldRecordCronTiming } from "./observability";
import { getHighlightGroups, getInitialRulePayload } from "./rules";
import { readValidatedBlockImport, readValidatedHighlightImport, validatePatternInput } from "./rule-import";
import { getRssAttemptDiagnostics, recordCronTiming, safeSyncRss, testRssFetch } from "./rss";
import { enqueueRss } from "./ingest-producer";
import { processIngestMessage } from "./ingest-consumer";
import { claimInlineSyncMinute } from "./inline-gate";
import { parseTimeoutReleaseGuids } from "./first-sync";
import type { IngestMessageV1 } from "./ingest-message";
import { adminSettingsResponse, adminStatus, adminUsersResponse, handleAdmin, isAdmin, updateAdminSettings } from "./settings";
import type { CronTimingSnapshot, Env, HomeTimingSnapshot, HomeTimings, User } from "./types";

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" role="img" aria-label="NodeSeek RSS Reader"><rect width="128" height="128" rx="30" fill="#fff"/><rect x="8" y="8" width="112" height="112" rx="24" fill="none" stroke="#111" stroke-width="8"/><path d="M34 35h16l31 43V35h15v58H80L49 50v43H34z" fill="#111"/><circle cx="38" cy="91" r="8" fill="#111"/><path d="M34 67c15 0 27 12 27 27" fill="none" stroke="#111" stroke-width="8" stroke-linecap="round"/><path d="M34 49c25 0 45 20 45 45" fill="none" stroke="#111" stroke-width="8" stroke-linecap="round"/></svg>`;
const manifest = { name: "NodeSeek RSS Reader", short_name: "NodeSeek RSS", start_url: "/", display: "standalone", background_color: "#000000", theme_color: "#000000", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] };
// Static interstitial shell for post links (/go?v=2#p=<post id>&u=<encoded source URL>).
// Card hrefs are root-relative, so every custom domain resolves to its own /go. Post
// params travel in the URL FRAGMENT on purpose: fragments never reach the server and do
// not participate in the HTTP cache key, so every post shares the single /go?v=2 cache
// entry (about 1KB per domain, one Domain request per shell version). The ?v= query
// stays in the cache key as the version lever: bump it to invalidate every cached shell
// at once. The shell is fully silent (owner request: 纯静默跳转): no title, no visible
// success text — the browser's theme-colored blank page is all the user sees. The shell
// runs client-side only: validate u against nodeseek.com hosts (anti open-redirect),
// broadcast the post id so already-open list tabs turn red, send the read receipt via
// keepalive fetch (server-side INSERT OR REPLACE is idempotent), then location.replace(u)
// so the back button returns to the list. The server never redirects.
const goInterstitialHtml = String.raw`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="referrer" content="no-referrer"></head><body><script>(function(){var q=new URLSearchParams(location.hash.slice(1));var target=q.get('u')||'';var ok=false;try{ok=/^(?:[a-z0-9-]+\.)*nodeseek\.com$/i.test(new URL(target).hostname)}catch(e){}if(!ok){document.body.innerHTML='<p style="font-family:system-ui;padding:2rem;line-height:1.6">链接无效或已过期，<a href="/">返回首页</a>。</p>';return}var id=Number(q.get('p')||0);if(Number.isInteger(id)&&id>0){try{var ch=new BroadcastChannel('nd-read');ch.postMessage({postId:id});ch.close()}catch(e){}fetch('/api/read-state',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({postId:id}),keepalive:true}).catch(function(){})}location.replace(target)})();</script></body></html>`;

function goInterstitial(): Response {
  return new Response(goInterstitialHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" } });
}

function requireUser(user: User | null): Response | null {
  return user ? null : json({ error: "需要登录" }, 401);
}

function isQuotaStop(error: unknown): boolean {
  return isDailyWriteQuotaError(error);
}

function isRemovedApiPath(path: string): boolean {
  return path === "/api/notification-settings"
    || path === "/api/account"
    || path === "/api/me/email"
    || path === "/api/me/telegram"
    || path === "/api/export/subscriptions"
    || path === "/api/import/subscriptions"
    || path === "/api/subscriptions"
    || path.startsWith("/api/subscriptions/");
}

async function listHighlights(env: Env, user: User): Promise<Response> {
  return json(await getHighlightGroups(env, user));
}

async function handleApi(request: Request, env: Env, user: User | null, url: URL): Promise<Response> {
  const path = url.pathname;
  if (path === "/api/debug/status" && request.method === "GET") return debugStatus(request, env);
  if (path === "/api/admin/settings" && request.method === "GET") return adminSettingsResponse(request, env);
  if (path === "/api/admin/settings" && request.method === "PUT") return updateAdminSettings(request, env);
  if (path === "/api/admin/users" && request.method === "GET") return adminUsersResponse(request, env);
  if (path === "/api/auth/register" && request.method === "POST") return register(request, env);
  if (path === "/api/auth/login" && request.method === "POST") return login(request, env);
  if (path === "/api/auth/logout" && request.method === "POST") return logout(request, env);
  if (path === "/api/me") return json(user);
  const notAuthed = requireUser(user);
  if (notAuthed) return notAuthed;
  const me = user!;

  if (path === "/api/posts") return json(await queryPosts(env, me, url));
  if (path === "/api/rss-test") return json({ results: await testRssFetch(env), timestamp: new Date().toISOString() });
  if (path === "/api/read-state" && request.method === "POST") {
    const body = await readJson<{ postId?: number }>(request);
    const postId = Number(body.postId || 0);
    if (!postId) return json({ error: "postId required" }, 400);
    await env.DB.prepare("INSERT OR REPLACE INTO read_states (user_id, post_id, opened_at) VALUES (?, ?, datetime('now'))").bind(me.id, postId).run();
    return json({ ok: true });
  }
  if (path === "/api/highlight-groups" && request.method === "GET") return listHighlights(env, me);
  if (path === "/api/highlight-groups" && request.method === "POST") {
    const body = await readJson<{ name?: string; color?: string }>(request);
    const name = (body.name || "").trim();
    const color = /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color! : "#ffe066";
    if (!name) return json({ error: "分组名不能为空" }, 400);
    const result = await env.DB.prepare("INSERT INTO highlight_groups (user_id, name, color, created_at, updated_at) VALUES (?, ?, ?, datetime('now'), datetime('now'))").bind(me.id, name, color).run();
    return json({ ok: true, id: Number(result.meta.last_row_id), name, color, patterns: [] });
  }
  const groupMatch = /^\/api\/highlight-groups\/(\d+)(\/clear)?$/.exec(path);
  if (groupMatch) {
    const groupId = Number(groupMatch[1]);
    const owned = await env.DB.prepare("SELECT id FROM highlight_groups WHERE id = ? AND user_id = ?").bind(groupId, me.id).first();
    if (!owned) return json({ error: "不存在" }, 404);
    if (request.method === "DELETE") {
      await env.DB.prepare("DELETE FROM highlight_rules WHERE group_id = ?").bind(groupId).run();
      await env.DB.prepare("DELETE FROM highlight_groups WHERE id = ?").bind(groupId).run();
      return json({ ok: true });
    }
    if (request.method === "POST" && groupMatch[2]) {
      await env.DB.prepare("DELETE FROM highlight_rules WHERE group_id = ?").bind(groupId).run();
      return json({ ok: true });
    }
    if (request.method === "PUT") {
      const body = await readJson<{ name?: string; color?: string; patterns?: string[] }>(request);
      const rawPatterns = Array.isArray(body.patterns) ? body.patterns : [];
      const details: { field: string; index: number; reason: string }[] = [];
      const patterns: string[] = [];
      for (const [patternIndex, rawPattern] of rawPatterns.entries()) {
        const result = validatePatternInput(rawPattern);
        if (result.ok) patterns.push(result.pattern);
        else details.push({ field: `patterns[${patternIndex}]`, index: patternIndex, reason: result.reason });
      }
      const name = (body.name || "").trim() || "未命名";
      const color = /^#[0-9a-f]{6}$/i.test(body.color || "") ? body.color! : "#ffe066";
      // Validate the whole replacement payload before any mutation: a PUT with
      // one invalid pattern must not delete the group's existing rules.
      if (details.length > 0) return json({ error: "规则数据无效", details }, 400);
      await env.DB.prepare("UPDATE highlight_groups SET name = ?, color = ?, updated_at = datetime('now') WHERE id = ?").bind(name, color, groupId).run();
      await env.DB.prepare("DELETE FROM highlight_rules WHERE group_id = ?").bind(groupId).run();
      for (const pattern of patterns) {
        await env.DB.prepare("INSERT INTO highlight_rules (group_id, pattern, created_at) VALUES (?, ?, datetime('now'))").bind(groupId, pattern).run();
      }
      return json({ ok: true });
    }
  }
  if (path === "/api/block-rules" && request.method === "GET") return json(await all(env.DB.prepare("SELECT id, pattern FROM block_rules WHERE user_id = ? ORDER BY id ASC").bind(me.id)));
  if (path === "/api/block-rules" && request.method === "POST") {
    const body = await readJson<{ pattern?: string }>(request);
    const result = validatePatternInput(body.pattern ?? "");
    if (!result.ok) return json({ error: result.reason }, 400);
    const insert = await env.DB.prepare("INSERT INTO block_rules (user_id, pattern, created_at) VALUES (?, ?, datetime('now'))").bind(me.id, result.pattern).run();
    return json({ ok: true, id: Number(insert.meta.last_row_id), pattern: result.pattern });
  }
  if (path === "/api/block-rules/clear" && request.method === "POST") {
    await env.DB.prepare("DELETE FROM block_rules WHERE user_id = ?").bind(me.id).run();
    return json({ ok: true });
  }
  const blockMatch = /^\/api\/block-rules\/(\d+)$/.exec(path);
  if (blockMatch && request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM block_rules WHERE id = ? AND user_id = ?").bind(Number(blockMatch[1]), me.id).run();
    return json({ ok: true });
  }
  if (path === "/api/export/highlights") return listHighlights(env, me);
  if (path === "/api/export/blocks") return json(await all(env.DB.prepare("SELECT pattern FROM block_rules WHERE user_id = ? ORDER BY id ASC").bind(me.id)));
  if (path === "/api/import/highlights" && request.method === "POST") return importHighlights(request, env, me);
  if (path === "/api/import/blocks" && request.method === "POST") return importBlocks(request, env, me);
  return json({ error: "Not found" }, 404);
}

function numberIfFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeHomeTiming(raw: unknown): HomeTimingSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const timingsRaw = source.timings && typeof source.timings === "object" ? source.timings as Record<string, unknown> : {};
  const queryRaw = timingsRaw.queryPosts && typeof timingsRaw.queryPosts === "object" ? timingsRaw.queryPosts as Record<string, unknown> : null;
  const renderRaw = timingsRaw.render && typeof timingsRaw.render === "object" ? timingsRaw.render as Record<string, unknown> : null;
  const timings: HomeTimings = {};
  const totalMs = numberIfFinite(timingsRaw.totalMs);
  if (totalMs !== undefined) timings.totalMs = totalMs;
  const authMs = numberIfFinite(timingsRaw.authMs);
  if (authMs !== undefined) timings.authMs = authMs;
  const adminStatusMs = numberIfFinite(timingsRaw.adminStatusMs);
  if (adminStatusMs !== undefined) timings.adminStatusMs = adminStatusMs;
  if (queryRaw) {
    const queryPosts: NonNullable<HomeTimings["queryPosts"]> = {};
    const queryTotal = numberIfFinite(queryRaw.totalMs);
    if (queryTotal !== undefined) queryPosts.totalMs = queryTotal;
    const dbPageMs = numberIfFinite(queryRaw.dbPageMs);
    if (dbPageMs !== undefined) queryPosts.dbPageMs = dbPageMs;
    timings.queryPosts = queryPosts;
  }
  if (renderRaw) {
    const render: NonNullable<HomeTimings["render"]> = {};
    const renderTotal = numberIfFinite(renderRaw.totalMs);
    if (renderTotal !== undefined) render.totalMs = renderTotal;
    const postsHtmlMs = numberIfFinite(renderRaw.postsHtmlMs);
    if (postsHtmlMs !== undefined) render.postsHtmlMs = postsHtmlMs;
    const htmlShellMs = numberIfFinite(renderRaw.htmlShellMs);
    if (htmlShellMs !== undefined) render.htmlShellMs = htmlShellMs;
    timings.render = render;
  }
  return {
    path: typeof source.path === "string" ? source.path : "",
    board: typeof source.board === "string" ? source.board : "",
    page: numberIfFinite(source.page) !== undefined ? Math.max(1, Math.floor(Number(source.page))) : 1,
    user: source.user === true,
    postCount: numberIfFinite(source.postCount) !== undefined ? Math.max(0, Math.floor(Number(source.postCount))) : 0,
    recordedAt: typeof source.recordedAt === "string" ? source.recordedAt : "",
    timings
  };
}

function normalizeCronTiming(raw: unknown): CronTimingSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const timingsRaw = source.timings && typeof source.timings === "object" ? source.timings as Record<string, unknown> : {};
  const rssRaw = timingsRaw.rssSync && typeof timingsRaw.rssSync === "object" ? timingsRaw.rssSync as Record<string, unknown> : {};
  const cpuRaw = source.cpu && typeof source.cpu === "object" ? source.cpu as Record<string, unknown> : {};
  const num = (value: unknown): number => numberIfFinite(value) ?? 0;
  const rssSync: CronTimingSnapshot["timings"]["rssSync"] = {
    fetchRssMs: num(rssRaw.fetchRssMs),
    fetchFirstStrategyMs: num(rssRaw.fetchFirstStrategyMs),
    fetchRetryStrategyMs: num(rssRaw.fetchRetryStrategyMs),
    parseItemsMs: num(rssRaw.parseItemsMs),
    parseItemCount: num(rssRaw.parseItemCount),
    prepareInsertMs: num(rssRaw.prepareInsertMs),
    insertBindRunMs: num(rssRaw.insertBindRunMs),
    insertNewCount: num(rssRaw.insertNewCount),
    insertExistingCount: num(rssRaw.insertExistingCount),
    insertLoopMs: num(rssRaw.insertLoopMs),
    insertPostsMs: num(rssRaw.insertPostsMs),
    writeSyncStateMs: num(rssRaw.writeSyncStateMs),
    totalMs: num(rssRaw.totalMs)
  };
  const optionalRssFields = ["guidExtractMs", "guidExtractCount", "fullParseMs", "fullParseCount", "guidMismatchCount", "enqueuedItems", "enqueuedMessages"] as const;
  for (const key of optionalRssFields) {
    const value = numberIfFinite(rssRaw[key]);
    if (value !== undefined) rssSync[key] = value;
  }
  const mergedPreflightMs = numberIfFinite(timingsRaw.mergedPreflightMs);
  const snapshot: CronTimingSnapshot = {
    recordedAt: typeof source.recordedAt === "string" ? source.recordedAt : "",
    ok: source.ok === true,
    firstSync: source.firstSync === true,
    inserted: num(source.inserted),
    timings: {
      rssSync,
      cleanupOldDataMs: num(timingsRaw.cleanupOldDataMs),
      totalMs: num(timingsRaw.totalMs),
      ...(mergedPreflightMs !== undefined ? { mergedPreflightMs } : {})
    },
    cpu: {
      rssParseItemsMs: num(cpuRaw.rssParseItemsMs),
      cleanupPrepMs: num(cpuRaw.cleanupPrepMs),
      totalMs: num(cpuRaw.totalMs)
    }
  };
  if (typeof source.error === "string" && source.error) snapshot.error = source.error;
  if (typeof source.sampled === "boolean") snapshot.sampled = source.sampled;
  if (typeof source.sampleRate === "number" && Number.isFinite(source.sampleRate)) snapshot.sampleRate = source.sampleRate;
  if (typeof source.forced === "boolean") snapshot.forced = source.forced;
  return snapshot;
}

const DEBUG_SYNC_KEYS = [
  "last_sync_at",
  "last_sync_error",
  "last_sync_strategy",
  "first_sync_done",
  "first_sync_started_at",
  "first_sync_guids",
  "first_sync_incomplete",
  "last_cleanup_at",
  "last_inline_tick_minute",
  "last_home_timing",
  "last_cron_timing",
  "last_ingest_error",
  "db_prune_index_state",
  "db_prune_last_error"
] as const;

async function debugStatus(request: Request, env: Env): Promise<Response> {
  if (!(await isAdmin(request, env))) return json({ error: "管理员 token 不正确" }, 401);
  const url = new URL(request.url);
  const live = url.searchParams.get("live") === "1";
  const startedAt = Date.now();
  const timings: Record<string, number> = {};
  const measure = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    const value = await fn();
    timings[key] = Date.now() - t0;
    return value;
  };
  const tableRows = await measure("tablesMs", async () => all<{ name: string }>(env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('posts', 'users', 'sync_state', 'app_settings')")));
  const tableNames = new Set(tableRows.map((row) => row.name));
  const syncRows = await measure("syncStateMs", async () => {
    const placeholders = DEBUG_SYNC_KEYS.map(() => "?").join(", ");
    return all<{ key: string; value: string; updated_at: string }>(env.DB.prepare(`SELECT key, value, updated_at FROM sync_state WHERE key IN (${placeholders}) ORDER BY updated_at DESC`).bind(...DEBUG_SYNC_KEYS));
  });
  const sync = Object.fromEntries(syncRows.map((row) => [row.key, { value: row.value, updatedAt: row.updated_at }]));
  const latestPost = await measure("latestPostMs", async () => env.DB.prepare("SELECT guid, title, link, published_at, fetched_at FROM posts ORDER BY published_at DESC LIMIT 1").first<{ guid: string; title: string; link: string; published_at: string; fetched_at: string }>());
  const rssResults = live ? await measure("rssTestMs", async () => testRssFetch(env)) : [];
  const rssDiagnostics = await measure("rssDiagnosticsMs", async () => getRssAttemptDiagnostics(env));
  const lastHomeTiming = await measure("homeTimingMs", async () => getLastHomeTiming(env));
  const lastCronTiming = await measure("cronTimingMs", async () => getLastCronTiming(env));
  const storage = await measure("storageMs", async () => {
    const sizeBytes = await readDatabaseSizeBytes(env).catch((error: unknown) => {
      console.error("readDatabaseSizeBytes failed", error instanceof Error ? error.message : String(error));
      return null;
    });
    // Derived from the filtered sync_state map above; no extra query.
    const indexEntry = sync[DB_PRUNE_INDEX_STATE_KEY];
    const indexState = decodeIndexSnapshot(indexEntry?.value ?? null, indexEntry?.updatedAt ?? null, indexEntry !== undefined);
    const indexDay = indexState.value === "2" ? isIndexDay(indexState) : false;
    const base = {
      sizeBytes,
      deletionEnabled: false,
      indexState: indexState.value,
      indexStateRaw: indexState.raw,
      indexStateInvalid: indexState.invalid,
      indexDay,
      lastPruneError: sync["db_prune_last_error"]?.value || null
    };
    let paidPlan: boolean;
    let limitMb: number;
    try {
      const pruneSettings = await readPruneSettings(env);
      paidPlan = pruneSettings.paidPlan;
      limitMb = pruneSettings.limitMb;
    } catch (error) {
      return { ...base, paidPlan: null, limitBytes: null, targetBytes: null, maxCapacityBytes: null, fivePostThresholdBytes: null, error: error instanceof Error ? error.message : String(error) };
    }
    const { limitBytes, targetBytes } = pruneThresholds(limitMb, paidPlan);
    const maxCapacityBytes = (paidPlan ? D1_PAID_MAX_CAPACITY_MB : D1_FREE_MAX_CAPACITY_MB) * 1_000_000;
    const fivePostThresholdBytes = Math.max(0, maxCapacityBytes - D1_FIVE_POST_MARGIN_MB * 1_000_000);
    return { ...base, paidPlan, limitBytes, targetBytes, maxCapacityBytes, fivePostThresholdBytes };
  });
  const latestRss = rssResults.find((result) => result.success && result.latestGuid);
  let missingFromDb: string[] = [];
  if (latestRss?.latestGuid && latestPost?.guid) {
    const latestRssId = Number(latestRss.latestGuid);
    const latestDbId = Number(latestPost.guid);
    if (Number.isFinite(latestRssId) && Number.isFinite(latestDbId) && latestRssId > latestDbId) {
      missingFromDb = Array.from({ length: latestRssId - latestDbId }, (_value, index) => String(latestDbId + index + 1));
    }
  }
  return json({
    ok: true,
    timestamp: new Date().toISOString(),
    timings: { ...timings, totalMs: Date.now() - startedAt },
    worker: { dbBinding: !!env.DB, rssUrl: env.RSS_URL || "https://rss.nodeseek.com/", adminSecretConfigured: !!env.ADMIN_SECRET },
    database: {
      tables: { posts: tableNames.has("posts"), users: tableNames.has("users"), sync_state: tableNames.has("sync_state"), app_settings: tableNames.has("app_settings") },
      latestPost
    },
    sync: {
      lastSyncAt: sync.last_sync_at?.value || "",
      lastSyncError: sync.last_sync_error?.value || "",
      lastSyncStrategy: sync.last_sync_strategy?.value || "",
      firstSyncDone: sync.first_sync_done?.value === "1",
      lastCleanupAt: sync.last_cleanup_at?.value || "",
      rows: syncRows
    },
    home: lastHomeTiming,
    cronTiming: lastCronTiming,
    storage,
    rss: { live, ok: live ? !!latestRss : null, latestItem: latestRss ? { guid: latestRss.latestGuid, title: latestRss.latestTitle, link: latestRss.latestLink, publishedAt: latestRss.latestPublishedAt } : null, itemCount: latestRss?.itemCount || 0, missingFromDb, results: rssResults, collectionMode: rssDiagnostics.collectionMode, statsScope: rssDiagnostics.statsScope, sampleLimit: rssDiagnostics.sampleLimit, attemptStats: rssDiagnostics.attemptStats, failureSummary: rssDiagnostics.failureSummary }
  });
}

async function getLastCronTiming(env: Env): Promise<CronTimingSnapshot | null> {
  const row = await env.DB.prepare("SELECT value, updated_at FROM sync_state WHERE key = 'last_cron_timing' LIMIT 1").first<{ value: string; updated_at: string }>();
  if (!row?.value) return null;
  try {
    const parsed = normalizeCronTiming(JSON.parse(row.value) as unknown);
    if (!parsed) return null;
    return { ...parsed, recordedAt: row.updated_at || parsed.recordedAt };
  } catch {
    return null;
  }
}

async function getLastHomeTiming(env: Env): Promise<HomeTimingSnapshot | null> {
  const row = await env.DB.prepare("SELECT value, updated_at FROM sync_state WHERE key = 'last_home_timing' LIMIT 1").first<{ value: string; updated_at: string }>();
  if (!row?.value) return null;
  try {
    const parsed = normalizeHomeTiming(JSON.parse(row.value) as unknown);
    if (!parsed) return null;
    return { ...parsed, recordedAt: row.updated_at || parsed.recordedAt };
  } catch {
    return null;
  }
}

async function storeLastHomeTiming(env: Env, snapshot: HomeTimingSnapshot): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO sync_state (key, value, updated_at) VALUES ('last_home_timing', ?, ?)").bind(JSON.stringify(snapshot), snapshot.recordedAt).run();
}

async function importHighlights(request: Request, env: Env, user: User): Promise<Response> {
  const outcome = await readValidatedHighlightImport(request);
  if (!outcome.ok) return outcome.response;
  const groupIdSeed = Date.now() * 1000 + crypto.getRandomValues(new Uint32Array(1))[0];
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("DELETE FROM highlight_rules WHERE group_id IN (SELECT id FROM highlight_groups WHERE user_id = ?)").bind(user.id),
    env.DB.prepare("DELETE FROM highlight_groups WHERE user_id = ?").bind(user.id)
  ];
  for (const [groupIndex, group] of outcome.value.entries()) {
    const groupId = groupIdSeed + groupIndex;
    statements.push(env.DB.prepare("INSERT INTO highlight_groups (id, user_id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))").bind(groupId, user.id, group.name, group.color));
    // Insert patterns in input order so import/export and the settings page preserve sequence.
    for (const pattern of group.patterns) {
      statements.push(env.DB.prepare("INSERT INTO highlight_rules (group_id, pattern, created_at) VALUES ((SELECT id FROM highlight_groups WHERE id = ? AND user_id = ?), ?, datetime('now'))").bind(groupId, user.id, pattern));
    }
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error("Highlight import batch failed", error);
    return json({ error: "高亮规则导入失败" }, 500);
  }
  return json({ ok: true });
}

async function importBlocks(request: Request, env: Env, user: User): Promise<Response> {
  const outcome = await readValidatedBlockImport(request);
  if (!outcome.ok) return outcome.response;
  const statements: D1PreparedStatement[] = [env.DB.prepare("DELETE FROM block_rules WHERE user_id = ?").bind(user.id)];
  for (const pattern of outcome.value) {
    statements.push(env.DB.prepare("INSERT INTO block_rules (user_id, pattern, created_at) VALUES (?, ?, datetime('now'))").bind(user.id, pattern));
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error("Block import batch failed", error);
    return json({ error: "屏蔽规则导入失败" }, 500);
  }
  return json({ ok: true });
}

function missingDbResponse(request: Request): Response {
  const message = "Cloudflare D1 binding DB is missing. Redeploy with build command `npm run deploy`, or add a D1 binding named DB to this Worker.";
  if (new URL(request.url).pathname.startsWith("/api/") || new URL(request.url).pathname === "/health") return json({ ok: false, error: message, dbBinding: false }, 500);
  return new Response(`<!doctype html><meta charset="utf-8"><title>NodeSeek RSS Reader Setup Error</title><body style="font-family:system-ui;margin:2rem;line-height:1.6"><h1>NodeSeek RSS Reader</h1><p>${message}</p><p>Open <code>/health</code> after fixing the binding.</p></body>`, { status: 500, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function health(env: Env): Promise<Response> {
  if (!env.DB) return json({ ok: false, dbBinding: false, tables: {} }, 500);
  try {
    const rows = await all<{ name: string }>(env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('posts', 'users', 'sync_state')"));
    const names = new Set(rows.map((row) => row.name));
    const tables = { posts: names.has("posts"), users: names.has("users"), sync_state: names.has("sync_state") };
    return json({ ok: Object.values(tables).every(Boolean), dbBinding: true, tables }, Object.values(tables).every(Boolean) ? 200 : 500);
  } catch (error) {
    return json({ ok: false, dbBinding: true, error: error instanceof Error ? error.message : String(error) }, 500);
  }
}

async function handleFetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/telegram/webhook") return new Response("Not found", { status: 404 });
  if (isRemovedApiPath(url.pathname)) return json({ error: "Not found" }, 404);
  if (request.method === "DELETE" && /^\/api\/admin\/users\/\d+$/.test(url.pathname)) {
    if (!(await isAdmin(request, env))) return json({ error: "管理员 token 不正确" }, 401);
    return json({ error: "管理员删除用户功能暂时维护中", code: "ADMIN_USER_DELETE_DISABLED" }, 503);
  }
  const isHomeRoute = url.pathname === "/" || /^\/page\/\d+$/.test(url.pathname);
  const homeTimings: HomeTimings | undefined = isHomeRoute ? { queryPosts: {}, render: {} } : undefined;
  const homeStart = isHomeRoute ? Date.now() : 0;
  if (url.pathname === "/icon.svg") return new Response(iconSvg, { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" } });
  if (url.pathname === "/manifest.webmanifest") return json(manifest, 200, { "cache-control": "public, max-age=86400" });
  if (url.pathname === "/go") return goInterstitial();
  if (url.pathname === "/health") return health(env);
  if (!env.DB) return missingDbResponse(request);
  if (url.pathname === "/admin") return handleAdmin(request, env);
  const authStart = isHomeRoute ? Date.now() : 0;
  const user = await currentUser(request, env);
  if (homeTimings) homeTimings.authMs = Date.now() - authStart;
  if (url.pathname.startsWith("/api/")) return handleApi(request, env, user, url);
  if (isHomeRoute && homeTimings) {
    const pageData = await queryPosts(env, user, url, homeTimings.queryPosts);
    const initialRules = await getInitialRulePayload(env, user, url.searchParams.get("rulesVersion"), url.searchParams.get("rulesCache") === "1");
    const adminStatusStart = Date.now();
    const admin = await adminStatus(request, env);
    homeTimings.adminStatusMs = Date.now() - adminStatusStart;
    const response = await renderHome(env, user, pageData, admin, homeTimings, initialRules);
    homeTimings.totalMs = Date.now() - homeStart;
    ctx.waitUntil(storeLastHomeTiming(env, { path: url.pathname, board: url.searchParams.get("board") || "", page: pageData.page, user: !!user, postCount: pageData.posts.length, recordedAt: new Date().toISOString(), timings: homeTimings }).catch((error: unknown) => console.error("storeLastHomeTiming failed", error instanceof Error ? error.message : String(error))));
    return response;
  }
  return new Response("Not found", { status: 404 });
}

export interface ScheduledOptions {
  // Deterministic clock seam for the prune/index window; the platform passes no
  // options, so production always uses the real clock.
  now?: () => Date;
}

function emptyRssSyncTiming(): CronTimingSnapshot["timings"]["rssSync"] {
  return {
    fetchRssMs: 0,
    fetchFirstStrategyMs: 0,
    fetchRetryStrategyMs: 0,
    parseItemsMs: 0,
    parseItemCount: 0,
    prepareInsertMs: 0,
    insertBindRunMs: 0,
    insertNewCount: 0,
    insertExistingCount: 0,
    insertLoopMs: 0,
    insertPostsMs: 0,
    writeSyncStateMs: 0,
    totalMs: 0
  };
}

export async function runScheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext, options?: ScheduledOptions): Promise<void> {
  const role = resolveCronRole(event.cron);
  const ingestMode = env.INGEST_MODE === "queue" ? "queue" : "inline";
  const clock = options?.now ?? (() => new Date());
  const run = createRunContext("cron", noteFirstInIsolate());
  console.log(JSON.stringify({ event: "cron_route", cron: event.cron, role, mode: ingestMode }));
  if (role !== "sync") {
    emitRunLog(run, "skipped", role === "unknown" ? "role_unknown" : `role_${role}`);
    return;
  }
  if (!env.DB) {
    emitRunLog(run, "failed", "missing_db");
    throw new Error("Cloudflare D1 binding DB is missing");
  }
  if (ingestMode === "inline") {
    const claim = await claimInlineSyncMinute(env);
    run.fields.inlineClaim = claim.claimed ? "won" : "duplicate";
    if (!claim.claimed) {
      emitRunLog(run, "skipped", "inline_tick_duplicate");
      return;
    }
  }

  const startedAt = Date.now();
  const preflightStartedAt = Date.now();
  let preflight: CronPreflight;
  let preflightQueryCount = 1;
  let settingsOk = true;
  try {
    preflight = await readMergedPreflight(env);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isQuotaStop(error)) {
      console.error("d1_daily_write_quota_exhausted", "merged_preflight", message);
      emitRunLog(run, "failed", "read_cron_state");
      return;
    }
    console.error("merged preflight failed; falling back to separate reads", message);
    let state: CronStateSnapshot;
    try {
      state = await readCronState(env);
    } catch (fallbackError) {
      const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      if (isQuotaStop(fallbackError)) {
        console.error("d1_daily_write_quota_exhausted", "initial_state", fallbackMessage);
      } else {
        console.error("readCronState failed; skipping scheduled work", fallbackMessage);
      }
      emitRunLog(run, "failed", "read_cron_state");
      return;
    }
    let settings: CronPreflight["settings"];
    try {
      settings = await readPruneSettings(env);
    } catch (settingsError) {
      if (isQuotaStop(settingsError)) {
        console.error("prune settings read hit D1 daily write quota; ending invocation", settingsError instanceof Error ? settingsError.message : String(settingsError));
        emitRunLog(run, "failed", "settings_quota");
        return;
      }
      settingsOk = false;
      settings = { paidPlan: false, limitMb: DB_PRUNE_DEFAULT_LIMIT_MB };
      const settingsMessage = (settingsError instanceof Error ? settingsError.message : String(settingsError)).slice(0, 200);
      console.error("prune_settings_read_failed", JSON.stringify({ key: "prune_settings", message: settingsMessage }));
    }
    let sizeBytes: number | null = null;
    try {
      sizeBytes = await readDatabaseSizeBytes(env);
    } catch (sizeError) {
      if (isQuotaStop(sizeError)) {
        console.error("readDatabaseSizeBytes hit D1 daily write quota; ending invocation", sizeError instanceof Error ? sizeError.message : String(sizeError));
        emitRunLog(run, "failed", "size_probe_quota");
        return;
      }
      console.error("readDatabaseSizeBytes before sync failed", sizeError instanceof Error ? sizeError.message : String(sizeError));
    }
    preflightQueryCount = 3;
    preflight = {
      indexState: state.indexState,
      firstSyncDone: state.firstSyncDone,
      firstSyncDoneValue: null,
      firstSyncIncomplete: null,
      lastCleanupAt: null,
      settings,
      sizeBytes
    };
  }
  const mergedPreflightMs = Date.now() - preflightStartedAt;
  if (preflight.indexState.invalid) {
    console.error("Invalid db_prune_index_state value; keeping it and disabling index maintenance", preflight.indexState.raw);
  }
  if (!preflight.indexState.invalid && preflight.indexState.value === "1") {
    try {
      await recoverIndexState(env, preflight.indexState, clock());
    } catch (error) {
      console.error("recoverIndexState failed; ending invocation", error instanceof Error ? error.message : String(error));
    }
    emitRunLog(run, "maintenance", "index_state_1");
    return;
  }

  const maxNewPosts = decideMaxNewPosts({ sizeBytes: preflight.sizeBytes, paid: settingsOk ? preflight.settings.paidPlan : null });
  const firstSyncHint = preflightQueryCount === 1 && preflight.firstSyncDoneValue === "1"
    ? { done: true as const, releasedGuids: parseTimeoutReleaseGuids(preflight.firstSyncIncomplete) }
    : undefined;
  const result = ingestMode === "queue"
    ? await enqueueRss(env, {
      ...(maxNewPosts === undefined ? {} : { maxNewPosts }),
      ...(firstSyncHint === undefined ? {} : { firstSyncHint })
    })
    : await safeSyncRss(env, {
      maxNewPosts,
      firstSyncDone: preflight.firstSyncDone
    });
  if (!result.ok && isQuotaStop(result.error)) {
    console.error("RSS sync hit D1 daily write quota; ending invocation", String(result.error ?? ""));
    emitRunLog(run, "failed", "rss_quota");
    return;
  }
  if (ingestMode === "queue") {
    run.fields.ingestMode = ingestMode;
    run.fields.enqueuedItems = result.timings?.enqueuedItems ?? 0;
    run.fields.enqueuedMessages = result.timings?.enqueuedMessages ?? 0;
  }

  const estimatedPrefix = estimatePrefixQueries(result, ingestMode) - PREFLIGHT_QUERY_CEILING + preflightQueryCount;
  const prefixOverCap = estimatedPrefix > D1_QUERY_LIMIT - DB_PRUNE_FINAL_QUERY_RESERVE;
  if (prefixOverCap) {
    console.error("prefix_over_platform_cap", JSON.stringify({ prefix: estimatedPrefix, cap: D1_QUERY_LIMIT - DB_PRUNE_FINAL_QUERY_RESERVE }));
  }
  const budget = createQueryBudget(D1_QUERY_LIMIT, DB_PRUNE_FINAL_QUERY_RESERVE, estimatedPrefix);
  let maintenanceInvocation = false;
  if (!prefixOverCap
    && settingsOk
    && !preflight.indexState.invalid
    && preflight.indexState.value === "0"
    && canClaimIndexBuild(preflight.indexState, clock())
    && result.ok
    && budgetRemaining(budget) >= DB_PRUNE_CLAIM_QUERY_RESERVE) {
    try {
      const claim = await claimIndexBuild(env, preflight.indexState.updatedAt, budget);
      if (claimAbortsNormalWork(claim.status) || (claim.status === "claimed" && !claim.token)) {
        // The claim may have committed 0 -> 1 but the response was lost;
        // let the next invocation recover from the main database.
        console.warn("index claim outcome is unknown; ending normal scheduling for main-DB recovery");
        emitRunLog(run, "skipped", "index_claim_unknown");
        return;
      }
      if (claim.status === "claimed" && claim.token) {
        maintenanceInvocation = true;
        await buildAndVerifyReadStatesIndex(env, claim.token, budget, clock());
      }
    } catch (error) {
      if (isQuotaStop(error)) {
        console.error("index build admission hit D1 daily write quota; ending invocation", error instanceof Error ? error.message : String(error));
        emitRunLog(run, "failed", "index_build_quota");
        return;
      }
      console.error("index build admission failed; staying 0", error instanceof Error ? error.message : String(error));
    }
  }
  if (maintenanceInvocation) {
    emitRunLog(run, "maintenance", "index_build");
    return;
  }

  const cleanupStartedAt = Date.now();
  let cleanupOldDataMs = 0;
  try {
    await cleanupOldData(env, preflightQueryCount === 1 ? { lastCleanupAt: preflight.lastCleanupAt } : undefined);
  } catch (error) {
    if (isQuotaStop(error)) {
      console.error("cleanupOldData hit D1 daily write quota; ending invocation", error instanceof Error ? error.message : String(error));
      emitRunLog(run, "failed", "cleanup_quota");
      return;
    }
    console.error("cleanupOldData failed unexpectedly; continuing", error instanceof Error ? error.message : String(error));
  }
  cleanupOldDataMs = Date.now() - cleanupStartedAt;

  const forceTiming = shouldForceCronTiming({ ok: result.ok, strategy: result.strategy });
  const timingChosen = shouldRecordCronTiming(forceTiming, event.scheduledTime);
  if (timingChosen) {
    try {
      await recordCronTiming(env, {
        recordedAt: new Date().toISOString(),
        ok: result.ok,
        firstSync: result.firstSync,
        inserted: result.inserted,
        timings: {
          rssSync: result.timings ?? emptyRssSyncTiming(),
          cleanupOldDataMs,
          totalMs: Date.now() - startedAt,
          mergedPreflightMs
        },
        cpu: {
          rssParseItemsMs: result.cpu?.parseItemsMs || 0,
          cleanupPrepMs: 0,
          totalMs: result.cpu?.parseItemsMs || 0
        },
        ...(result.error ? { error: result.error } : {}),
        sampled: !forceTiming,
        forced: forceTiming,
        sampleRate: 2
      });
    } catch (error) {
      if (isQuotaStop(error)) {
        console.error("recordCronTiming hit D1 daily write quota; ending invocation", error instanceof Error ? error.message : String(error));
        emitRunLog(run, "failed", "record_timing_quota");
        return;
      }
      console.error("recordCronTiming failed unexpectedly; continuing", error instanceof Error ? error.message : String(error));
    }
  }

  run.fields.mergedPreflightMs = mergedPreflightMs;
  emitRunLog(run, result.ok ? "ok" : "failed", result.ok ? null : "rss_sync");
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    noteFirstInIsolate();
    try {
      return await handleFetch(request, env, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (new URL(request.url).pathname.startsWith("/api/")) return json({ ok: false, error: message }, 500);
      return new Response(`<!doctype html><meta charset="utf-8"><title>NodeSeek RSS Reader Error</title><body style="font-family:system-ui;margin:2rem;line-height:1.6"><h1>NodeSeek RSS Reader Error</h1><pre style="white-space:pre-wrap">${message.replace(/[&<>'"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[ch] || ch))}</pre><p>Check <code>/health</code> and Cloudflare Worker bindings.</p></body>`, { status: 500, headers: { "content-type": "text/html; charset=utf-8" } });
    }
  },
  scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    return runScheduled(event, env, ctx);
  },
  async queue(batch: MessageBatch<IngestMessageV1>, env: Env, _ctx?: ExecutionContext): Promise<void> {
    const run = createRunContext("consumer", noteFirstInIsolate());
    let ackCount = 0;
    let retryCount = 0;
    let inserted = 0;
    let skipped = 0;
    let itemCount = 0;
    for (const message of batch.messages) {
      itemCount += Array.isArray(message.body?.items) ? message.body.items.length : 0;
      try {
        const result = await processIngestMessage(env, message.body);
        if (!result.ok) {
          message.retry();
          retryCount += 1;
          continue;
        }
        message.ack();
        ackCount += 1;
        inserted += result.inserted;
        skipped += result.skipped;
      } catch (error) {
        console.error("ingest consumer failed", error instanceof Error ? error.message : String(error));
        message.retry();
        retryCount += 1;
      }
    }
    run.fields.itemCount = itemCount;
    run.fields.insertedCount = inserted;
    run.fields.skippedCount = skipped;
    run.fields.ackCount = ackCount;
    run.fields.retryCount = retryCount;
    emitRunLog(run, retryCount === 0 ? "ok" : "failed", retryCount === 0 ? null : "ingest_retry");
  }
};
