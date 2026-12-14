import type { SearchAnchorKind } from "./search";
import type { IngestMessageV1 } from "./ingest-message";

export type DbPruneIndexState = "0" | "1" | "2";

export interface Env {
  DB: D1Database;
  INGEST_QUEUE: Queue<IngestMessageV1>;
  RSS_URL?: string;
  COMMIT_VERSION?: string;
  TELEGRAM_BOT_TOKEN?: string;
  BREVO_API_KEY?: string;
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  ADMIN_SECRET?: string;
  READ_STATE_RETENTION_DAYS?: string;
  PUSH_LOG_RETENTION_DAYS?: string;
  INGEST_MODE?: string;
  INGEST_ITEMS_PER_MESSAGE?: string;
  HTML_MODE?: string;
  MEASURE_CRON?: string;
  // Owner-only CPU-stage experiment switch for the factory test branch.
  // Inline resolves exact "3" (v3), exact "2" (v2), or a trimmed "1" (v1);
  // queue only observes "3" (`queue-v3`). Absent/other values are off.
  ABCD_EXPERIMENT?: string;
}

export interface User {
  id: number;
  username: string;
  email: string | null;
  telegram_chat_id: string | null;
  telegram_bind_code: string | null;
  telegram_bind_code_expires_at: string | null;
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

export interface Subscription {
  id: number;
  user_id: number;
  pattern: string;
  send_email: number;
  send_telegram: number;
}

export interface SearchPageMeta {
  terms: string[];
  anchor: string;
  anchorKind: SearchAnchorKind;
  building: boolean;
}

export interface PageData {
  posts: Post[];
  page: number;
  pageSize: number;
  board: string;
  query: string;
  search?: SearchPageMeta;
  searchError?: string;
  syncError?: string;
}

export interface HomeTimings {
  totalMs?: number;
  authMs?: number;
  adminStatusMs?: number;
  queryPosts?: {
    totalMs?: number;
    searchParseMs?: number;
    searchQueryMs?: number;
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
  query: string;
  board: string;
  page: number;
  user: boolean;
  postCount: number;
  recordedAt: string;
  timings: HomeTimings;
}

export interface NotificationCursor {
  postId: number;
  subscriptionId: number;
  channel: string;
}

export interface CronTimingSnapshot {
  recordedAt: string;
  ok: boolean;
  firstSync: boolean;
  inserted: number;
  ranProcessSubscriptions: boolean;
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
        indexFailureCount?: number;
      };
    processSubscriptionsMs: number;
    cleanupOldDataMs: number;
    totalMs: number;
    mergedPreflightMs?: number;
    windowOpen?: boolean;
    pruneAttempted?: boolean;
    pruneWindowSkipped?: boolean;
    pruneSkipReason?: string;
    pruneLeaseMs?: number;
    notifications?: {
      attempts: number;
      matches: number;
      skipped: number;
      cursorPostId: number;
    };
  };
  cpu: {
    rssParseItemsMs: number;
    processSubscriptionsCompileMs: number;
    processSubscriptionsMatchMs: number;
    cleanupPrepMs: number;
    totalMs: number;
  };
  error?: string;
  notificationCursor?: NotificationCursor;
  sampled?: boolean;
  sampleRate?: number;
  forced?: boolean;
}
