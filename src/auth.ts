import { clearSessionCookie, getCookie, nowIso, one, readJson, setSessionCookie } from "./db";
import type { Env, User } from "./types";

const sessionDays = 30;

function toBase64(bytes: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function randomToken(bytes = 32): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations: 100000, hash: "SHA-256" }, key, 256);
  return toBase64(bits);
}

export async function currentUser(request: Request, env: Env): Promise<User | null> {
  const sessionId = getCookie(request, "session");
  if (!sessionId) return null;
  const row = await one<User>(env.DB.prepare("SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?").bind(sessionId, nowIso()));
  return row ? { id: row.id, username: row.username } : null;
}

async function createSession(env: Env, userId: number): Promise<{ id: string; expires: Date }> {
  const id = randomToken();
  const expires = new Date(Date.now() + sessionDays * 86400 * 1000);
  await env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)").bind(id, userId, expires.toISOString(), nowIso()).run();
  return { id, expires };
}

export async function register(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ username?: string; password?: string }>(request);
  const username = (body.username || "").trim();
  const password = body.password || "";
  if (!/^[A-Za-z0-9_\-]{3,32}$/.test(username) || password.length < 6) return Response.json({ error: "用户名需 3-32 位，密码至少 6 位" }, { status: 400 });
  const salt = randomToken(16);
  const passwordHash = await hashPassword(password, salt);
  let result: { meta: { last_row_id: number } };
  try {
    result = await env.DB.prepare("INSERT INTO users (username, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").bind(username, passwordHash, salt, nowIso(), nowIso()).run();
  } catch (error) {
    // Only a real username collision is a 409; any other failure (D1 hiccup,
    // constraint elsewhere) must not masquerade as "username already exists".
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      return Response.json({ error: "用户名已存在" }, { status: 409 });
    }
    return Response.json({ error: "注册失败，请重试" }, { status: 500 });
  }
  const session = await createSession(env, Number(result.meta.last_row_id));
  return Response.json({ ok: true }, { headers: { "set-cookie": setSessionCookie(session.id, session.expires) } });
}

export async function login(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ username?: string; password?: string }>(request);
  const row = await one<{ id: number; password_hash: string; password_salt: string }>(env.DB.prepare("SELECT id, password_hash, password_salt FROM users WHERE username = ?").bind((body.username || "").trim()));
  if (!row) return Response.json({ error: "用户名或密码错误" }, { status: 401 });
  const passwordHash = await hashPassword(body.password || "", row.password_salt);
  if (passwordHash !== row.password_hash) return Response.json({ error: "用户名或密码错误" }, { status: 401 });
  const session = await createSession(env, row.id);
  return Response.json({ ok: true }, { headers: { "set-cookie": setSessionCookie(session.id, session.expires) } });
}

export async function logout(request: Request, env: Env): Promise<Response> {
  const sessionId = getCookie(request, "session");
  if (sessionId) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(sessionId).run();
  return Response.json({ ok: true }, { headers: { "set-cookie": clearSessionCookie() } });
}
