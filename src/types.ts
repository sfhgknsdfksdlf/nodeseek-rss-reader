import type { IngestMessageV1 } from "./ingest-message";

export type DbPruneIndexState = "0" | "1" | "2";

export interface Env {
  DB: D1Database;
  INGEST_QUEUE: Queue<IngestMessageV1>;
  RSS_URL?: string;
  COMMIT_VERSION?: string;
  ADMIN_SECRET?: string;
  READ_STATE_RETENTION_DAYS?: string;
  INGEST_MODE?: string;
  INGEST_ITEMS_PER_MESSAGE?: string;
  HTML_MODE?: string;
}

export interface User {
  id: number;
  username: string;
}

export interface Post {
  id: number;
  guid: string;
  title: string;
  link: string;
  content_html: string;
  content_text: string;
  author: string | null;
  board_key: string | null;
  published_at: string;
  fetched_at: string;
  is_read?: number;
}

export type RssNewPost = Omit<Post, "id" | "is_read">;

export interface HighlightGroup {
  id: number;
  user_id: number;
  name: string;
  color: string;
  patterns: string[];
}

export interface BlockRule {
  id: number;
  user_id: number;
  pattern: string;
}

export interface PageData {
  posts: Post[];
  page: number;
  pageSize: number;
  board: string;
  syncError?: string;
}

export interface HomeTimings {
  totalMs?: number;
  authMs?: number;
  adminStatusMs?: number;
  queryPosts?: {
    totalMs?: number;
    dbPageMs?: number;
  };
  render?: {
    totalMs?: number;
    postsHtmlMs?: number;
    htmlShellMs?: number;
  };
}

export interface HomeTimingSnapshot {
  path: string;
  board: string;
  page: number;
  user: boolean;
  postCount: number;
  recordedAt: string;
  timings: HomeTimings;
}

export interface CronTimingSnapshot {
  recordedAt: string;
  ok: boolean;
  firstSync: boolean;
  inserted: number;
  timings: {
    rssSync: {
      fetchRssMs: number;
      fetchFirstStrategyMs: number;
      fetchRetryStrategyMs: number;
      parseItemsMs: number;
      parseItemCount: number;
      prepareInsertMs: number;
      insertBindRunMs: number;
      insertNewCount: number;
      insertExistingCount: number;
      insertLoopMs: number;
      insertPostsMs: number;
      writeSyncStateMs: number;
      totalMs: number;
      guidExtractMs?: number;
      guidExtractCount?: number;
      fullParseMs?: number;
      fullParseCount?: number;
      guidMismatchCount?: number;
      enqueuedItems?: number;
      enqueuedMessages?: number;
    };
    cleanupOldDataMs: number;
    totalMs: number;
    mergedPreflightMs?: number;
  };
  cpu: {
    rssParseItemsMs: number;
    cleanupPrepMs: number;
    totalMs: number;
  };
  error?: string;
  sampled?: boolean;
  sampleRate?: number;
  forced?: boolean;
}
