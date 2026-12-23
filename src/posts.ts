import { all, one } from "./db";
import { normalizeBoard } from "./board";
import { runtimeSettings } from "./settings";
import type { Env, HomeTimings, PageData, Post, User } from "./types";

// Keep bound offsets well below SQLite/D1 integer limits while allowing ordinary page numbers.
const MAX_PAGE_OFFSET = 2_000_000_000;

export async function queryPosts(env: Env, user: User | null, url: URL, timings?: HomeTimings["queryPosts"]): Promise<PageData> {
  const totalStart = Date.now();
  const board = normalizeBoard(url.searchParams.get("board"));
  const settings = await runtimeSettings(env);
  const pageSize = settings.pageSize;
  const urlPage = /\/page\/(\d+)/.exec(url.pathname)?.[1];
  const rawPage = url.searchParams.get("page") || urlPage || "1";
  const parsedPage = Number(rawPage);
  const maxPage = Math.floor(MAX_PAGE_OFFSET / pageSize) + 1;
  const page = Number.isSafeInteger(parsedPage) ? Math.min(maxPage, Math.max(1, parsedPage)) : 1;
  const offset = (page - 1) * pageSize;
  const args: unknown[] = [];
  let sql = "SELECT p.*, " + (user ? "CASE WHEN r.post_id IS NULL THEN 0 ELSE 1 END" : "0") + " AS is_read FROM posts p ";
  if (user) {
    sql += "LEFT JOIN read_states r ON r.post_id = p.id AND r.user_id = ? ";
    args.push(user.id);
  }
  if (board) {
    sql += "WHERE p.board_key = ? ";
    args.push(board);
  }
  sql += "ORDER BY p.published_at DESC, p.id DESC LIMIT ? OFFSET ?";
  args.push(pageSize, offset);
  const dbPageStart = Date.now();
  const posts = await all<Post>(env.DB.prepare(sql).bind(...args));
  if (timings) timings.dbPageMs = Date.now() - dbPageStart;
  const syncError = posts.length === 0 ? (await one<{ value: string }>(env.DB.prepare("SELECT value FROM sync_state WHERE key = 'last_sync_error'")))?.value || "" : "";
  if (timings) timings.totalMs = Date.now() - totalStart;
  return { posts, page, pageSize, board, syncError };
}
