import { all, json, nowIso, one } from "./db";
import { decodeStoredPruneLimitMb, encodePruneLimitMb, readIndexState } from "./prune";
import type { Env } from "./types";

export interface RuntimeSettings {
  readStateRetentionDays: number;
  dbPruneLimitMb: number;
  d1PaidEnabled: boolean;
  pageSize: number;
}

function clampDays(value: unknown, fallback: number): number {
  const number = Math.floor(Number(value));
  if (!Number.isFinite(number)) return fallback;
  return Math.min(3650, Math.max(1, number));
}

function clampPageSize(value: unknown): number {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return 80;
  const number = Number(value);
  if (!Number.isInteger(number)) return 80;
  return Math.min(500, Math.max(10, number));
}

function parseD1Paid(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO app_settings (key, value, encrypted, updated_at) VALUES (?, ?, 0, ?)").bind(key, value, nowIso()).run();
}

const runtimeSettingKeys = [
  "read_state_retention_days",
  "db_prune_limit_mb",
  "d1_paid_enabled",
  "page_size"
] as const;

export async function runtimeSettings(env: Env): Promise<RuntimeSettings> {
  const placeholders = runtimeSettingKeys.map(() => "?").join(", ");
  const rows = await all<{ key: string; value: string; encrypted: number }>(
    env.DB.prepare(`SELECT key, value, encrypted FROM app_settings WHERE key IN (${placeholders})`).bind(...runtimeSettingKeys)
  );
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const read = (key: string): string => {
    const row = byKey.get(key);
    return row && !row.encrypted ? row.value : "";
  };
  const paid = parseD1Paid(read("d1_paid_enabled"));
  return {
    readStateRetentionDays: clampDays(read("read_state_retention_days") || env.READ_STATE_RETENTION_DAYS, 7),
    dbPruneLimitMb: decodeStoredPruneLimitMb(read("db_prune_limit_mb"), paid),
    d1PaidEnabled: paid,
    pageSize: clampPageSize(read("page_size"))
  };
}

function tokenFromRequest(request: Request): string {
  return new URL(request.url).searchParams.get("token") || request.headers.get("x-admin-token") || "";
}

// Constant-time secret comparison: hash both values to fixed-size digests and
// XOR-accumulate, so response timing reveals nothing about where (or whether)
// the provided token differs from ADMIN_SECRET. URL-query access stays the
// approved admin auth model (owner decision, 2026-09-06); only the comparison
// is hardened.
async function secretTokensEqual(provided: string, secret: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [providedDigest, secretDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret))
  ]);
  const providedBytes = new Uint8Array(providedDigest);
  const secretBytes = new Uint8Array(secretDigest);
  let diff = 0;
  for (let index = 0; index < providedBytes.length; index++) diff |= providedBytes[index] ^ secretBytes[index];
  return diff === 0;
}

export async function isAdmin(request: Request, env: Env): Promise<boolean> {
  return !!env.ADMIN_SECRET && await secretTokensEqual(tokenFromRequest(request), env.ADMIN_SECRET);
}

export async function adminStatus(request: Request, env: Env): Promise<{ adminSecretConfigured: boolean; adminAuthenticated: boolean }> {
  return { adminSecretConfigured: !!env.ADMIN_SECRET, adminAuthenticated: await isAdmin(request, env) };
}

export async function handleAdmin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!env.ADMIN_SECRET) {
    return new Response(adminSetupHtml(), { status: 503, headers: { "content-type": "text/html; charset=utf-8" } });
  }
  if (!(await secretTokensEqual(url.searchParams.get("token") || "", env.ADMIN_SECRET))) return new Response(adminSetupHtml("管理链接中的 token 不正确。"), { status: 403, headers: { "content-type": "text/html; charset=utf-8" } });
  return new Response(adminPageHtml(url.searchParams.get("token") || ""), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export async function adminSettingsResponse(request: Request, env: Env): Promise<Response> {
  if (!(await isAdmin(request, env))) return json({ admin: false, adminSecretConfigured: !!env.ADMIN_SECRET }, 401);
  const settings = await runtimeSettings(env);
  const indexState = await readIndexState(env);
  return json({
    admin: true,
    adminSecretConfigured: !!env.ADMIN_SECRET,
    readStateRetentionDays: settings.readStateRetentionDays,
    pageSize: settings.pageSize,
    dbPruneLimitMb: settings.dbPruneLimitMb,
    d1PaidEnabled: settings.d1PaidEnabled,
    dbPruneIndexState: indexState.value,
    dbPruneIndexStateInvalid: indexState.invalid
  });
}

export async function updateAdminSettings(request: Request, env: Env): Promise<Response> {
  if (!(await isAdmin(request, env))) return json({ error: "管理员 token 不正确，请打开 /admin?token=你的ADMIN_SECRET" }, 401);
  const parsed = await request.json().catch(() => ({}));
  const body = (parsed && typeof parsed === "object" ? parsed : {}) as {
    readStateRetentionDays?: unknown;
    dbPruneLimitMb?: unknown;
    d1PaidEnabled?: unknown;
    pageSize?: unknown;
  };
  const updates: Array<[string, string]> = [];
  if (body.readStateRetentionDays !== undefined) updates.push(["read_state_retention_days", String(clampDays(body.readStateRetentionDays, 7))]);
  const paidProvided = body.d1PaidEnabled !== undefined;
  const paid = paidProvided ? parseD1Paid(body.d1PaidEnabled) : undefined;
  if (paidProvided) updates.push(["d1_paid_enabled", paid ? "1" : "0"]);
  if (body.dbPruneLimitMb !== undefined) {
    let effectivePaid = paid;
    if (effectivePaid === undefined) {
      const stored = await one<{ value: string }>(env.DB.prepare("SELECT value FROM app_settings WHERE key = 'd1_paid_enabled'"));
      effectivePaid = parseD1Paid(stored?.value);
    }
    updates.push(["db_prune_limit_mb", encodePruneLimitMb(body.dbPruneLimitMb, effectivePaid)]);
  }
  if (body.pageSize !== undefined) updates.push(["page_size", String(clampPageSize(body.pageSize))]);
  for (const [key, value] of updates) await setSetting(env, key, value);
  return json({ ok: true });
}

export async function adminUsersResponse(request: Request, env: Env): Promise<Response> {
  if (!(await isAdmin(request, env))) return json({ error: "管理员 token 不正确" }, 401);
  const result = await env.DB.prepare(`
    SELECT
      u.id,
      u.username,
      u.created_at,
      (SELECT COUNT(*) FROM highlight_groups hg WHERE hg.user_id = u.id) AS highlight_group_count,
      (SELECT COUNT(*) FROM block_rules br WHERE br.user_id = u.id) AS block_rule_count,
      (SELECT COUNT(*) FROM read_states rs WHERE rs.user_id = u.id) AS read_count
    FROM users u
    ORDER BY u.created_at DESC
  `).all();
  return json({ users: result.results || [] });
}

function adminSetupHtml(error = ""): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NodeSeek RSS Reader 管理员设置</title><style>body{font-family:system-ui;margin:0;background:#f8f8f8;color:#111}.wrap{max-width:760px;margin:0 auto;padding:18px}.card{background:#fff;border:1px solid #ddd;border-radius:18px;padding:14px}.code{font-weight:700;background:#eee;border-radius:8px;padding:.1rem .35rem;cursor:pointer}button{border:1px solid #ddd;border-radius:12px;background:#fff;padding:.35rem .55rem}li{margin:.35rem 0}.err{color:#d71920}@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f5}.card{background:#000;border-color:#2a2a2a}.code{background:#222}}</style><body><main class="wrap"><h1>管理员设置</h1>${error ? `<p class="err">${error}</p>` : ""}<section class="card"><p>请在 Cloudflare Worker 中添加一个 Secret。</p><ol><li>打开 Cloudflare 控制台。</li><li>进入「Workers 和 Pages / Workers & Pages」。</li><li>点击当前 Worker：<span class="code">nodeseek-rss-reader</span>。</li><li>打开「设置 / Settings」。</li><li>打开「变量和机密 / Variables and Secrets」。</li><li>点击「添加 / Add」。</li><li>类型选择「机密 / Secret」。</li><li>「变量名称 / Variable name」填 <span class="code" data-copy="ADMIN_SECRET">ADMIN_SECRET</span> <button data-copy="ADMIN_SECRET">复制</button>。</li><li>「值 / Value」填 32-64 位小写字母数字，例如 <span class="code" data-copy="r7m4qp9vz2kx8nw6ta3yh5bc1ls0defg">r7m4qp9vz2kx8nw6ta3yh5bc1ls0defg</span> <button data-copy="r7m4qp9vz2kx8nw6ta3yh5bc1ls0defg">复制</button>。</li><li>保存前复制并安全保存这个值；Cloudflare 保存后不会再显示明文。</li><li>点击输入框下方的空白处，让「保存 / Save」按钮变亮。</li><li>点击「保存 / Save」；如果弹出部署选择，点击「不部署 / Do not deploy」即可生效。</li><li>打开 <span class="code">/admin?token=你的ADMIN_SECRET</span>，并保存完整链接为书签。</li></ol><p>推荐只用小写字母和数字。URL 的域名不区分大小写，但 <code>token</code> 参数值区分大小写；不推荐特殊字符。</p></section></main><script>document.querySelectorAll('[data-copy]').forEach(el=>el.onclick=async()=>{await navigator.clipboard.writeText(el.dataset.copy);el.textContent='已复制'})</script></body></html>`;
}

function adminPageHtml(token: string): string {
  const safeToken = token.replace(/[&<>'"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[ch] || ch));
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>NodeSeek RSS Reader 管理员</title><style>:root{color-scheme:light dark}body{font-family:system-ui;margin:0;background:#f8f8f8;color:#111}.wrap{max-width:860px;margin:0 auto;padding:14px}.card{display:grid;gap:10px;background:#fff;border:1px solid #ddd;border-radius:18px;padding:14px;margin-bottom:14px}input,select,button{font:inherit;border:1px solid #ddd;border-radius:12px;padding:.5rem}.primary{background:#1663ff;border-color:#1663ff;color:#fff}label{display:grid;gap:4px}.muted{color:#666}.user{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;align-items:center;border:1px solid #ddd;border-radius:14px;padding:10px}.user b{overflow:hidden;text-overflow:ellipsis}.stats{font-size:12px;color:#666}@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f5}.card,input,select,button,.user{background:#000;color:#f5f5f5;border-color:#2a2a2a}.muted,.stats{color:#aaa}}</style><body><main class="wrap"><h1>管理员配置</h1><form class="card" id="adminForm"><label>已读保留天数<input name="readStateRetentionDays" id="readStateRetentionDays" type="number" min="1" max="3650" required></label><label>每页数量 / Page size<input name="pageSize" id="pageSize" type="number" min="10" max="500" step="1" required value="80"><span class="muted">有效范围：10-500，默认 80</span></label><label>付费版 D1<select name="d1PaidEnabled" id="d1PaidEnabled"><option value="0">免费版（500MB）</option><option value="1">付费版（10GB）</option></select></label><label>数据库容量探针阈值（MB）<input name="dbPruneLimitMb" id="dbPruneLimitMb" type="number" min="100" max="9850" step="1" required><span class="muted" id="capacityHint">当前阶段仅保留容量探针与索引诊断，不执行容量删帖或清理；容量阈值与付费版开关仅用于探针展示。</span></label><button class="primary">保存</button><a href="/">返回阅读器</a><p class="muted">管理链接包含 SECRET，请不要分享。请保存当前完整链接为书签。</p></form><section class="card"><h2>用户管理</h2><button type="button" id="refreshUsers">刷新用户列表</button><p class="muted">删除用户功能暂时维护中。</p><div id="users" class="muted">加载中</div></section></main><script>const token='${safeToken}';const $=s=>document.querySelector(s);function esc(value){return String(value==null?'':value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]))}function toast(m){alert(m)}async function load(){const r=await fetch('/api/admin/settings?token='+encodeURIComponent(token));if(!r.ok){toast('管理员 token 不正确');return}const s=await r.json();$('#readStateRetentionDays').value=s.readStateRetentionDays;$('#pageSize').value=s.pageSize;$('#d1PaidEnabled').value=s.d1PaidEnabled?'1':'0';$('#dbPruneLimitMb').value=s.dbPruneLimitMb;$('#capacityHint').textContent='当前阶段仅保留容量探针与索引诊断，不执行容量删帖或清理；容量阈值与付费版开关仅用于探针展示。索引状态 '+s.dbPruneIndexState+(s.dbPruneIndexStateInvalid?'（配置值无效，索引状态不可用）':'')+'（0=未验证，1=建索引/恢复，2=已验证）；免费版最大容量 500MB，付费版 10GB，超过最大容量减 2MB 时新帖最多写入 5 条。';loadUsers()}async function loadUsers(){const r=await fetch('/api/admin/users?token='+encodeURIComponent(token));if(!r.ok){$('#users').textContent='用户列表加载失败';return}const data=await r.json();$('#users').innerHTML=data.users.length?data.users.map(u=>'<div class="user"><div><b>'+esc(u.username)+'</b><div class="stats">高亮 '+Number(u.highlight_group_count||0)+' · 屏蔽 '+Number(u.block_rule_count||0)+' · 已读 '+Number(u.read_count||0)+'</div></div></div>').join(''):'暂无用户'}$('#refreshUsers').onclick=loadUsers;$('#adminForm').onsubmit=async e=>{e.preventDefault();const body=Object.fromEntries(new FormData(e.target));body.readStateRetentionDays=Number(body.readStateRetentionDays);body.pageSize=Number(body.pageSize);body.d1PaidEnabled=Number(body.d1PaidEnabled);body.dbPruneLimitMb=Number(body.dbPruneLimitMb);const r=await fetch('/api/admin/settings?token='+encodeURIComponent(token),{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(body)});toast(r.ok?'已保存':'保存失败')};$('#d1PaidEnabled').onchange=()=>{$('#dbPruneLimitMb').value=$('#d1PaidEnabled').value==='1'?'9850':'480'};load()</script></body></html>`;
}
