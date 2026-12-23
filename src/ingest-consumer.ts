// Queue ingest consumer. One message carries pre-filtered RSS chunks; the
// consumer owns the expensive work the sync cron must not do: full parse,
// sanitize, text extraction, and INSERT OR IGNORE.
//
// Idempotency comes from posts.guid UNIQUE; replaying a message inserts nothing
// new. Malformed messages and item-level invalid entries are acknowledged and
// skipped as before; a failed posts batch returns ok=false so Queue retries.
import { nowIso } from "./db";
import { isValidIngestMessage, type IngestMessageV1 } from "./ingest-message";
import { parseChunkFull, parseChunkFullHtml } from "./rss";
import type { Env } from "./types";

export interface IngestProcessResult {
  ok: boolean;
  inserted: number;
  skipped: number;
  error?: string;
}

const INSERT_POST_SQL = "INSERT OR IGNORE INTO posts (guid, title, link, content_html, content_text, author, board_key, published_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";

export async function processIngestMessage(env: Env, message: IngestMessageV1): Promise<IngestProcessResult> {
  if (!isValidIngestMessage(message)) {
    console.error(JSON.stringify({ event: "ingest_invalid_message" }));
    return { ok: true, inserted: 0, skipped: 0 };
  }

  const parsedItems = [];
  const useRewriter = env.HTML_MODE === "rewriter";
  let skipped = 0;
  for (const entry of message.items) {
    const parsed = useRewriter ? await parseChunkFullHtml(entry.chunk, entry.guid) : parseChunkFull(entry.chunk, entry.guid);
    const { item } = parsed;
    if (!item.guid || !item.title || !item.link) {
      skipped += 1;
      console.warn(JSON.stringify({ event: "ingest_item_skipped", reason: "missing_guid_title_or_link" }));
      continue;
    }
    parsedItems.push(item);
  }
  if (parsedItems.length === 0) return { ok: true, inserted: 0, skipped };

  const fetchedAt = nowIso();
  const statements = parsedItems.map((item) =>
    env.DB.prepare(INSERT_POST_SQL).bind(item.guid, item.title, item.link, item.contentHtml, item.contentText, item.author || null, item.board || null, item.publishedAt, fetchedAt)
  );
  try {
    const results = await env.DB.batch(statements);
    let inserted = 0;
    for (const result of results) {
      if (result && result.meta.changes) inserted += 1;
    }
    return { ok: true, inserted, skipped };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("ingest consumer insert failed", message);
    return { ok: false, inserted: 0, skipped, error: message };
  }
}
