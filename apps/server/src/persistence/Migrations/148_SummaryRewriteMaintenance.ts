import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/** Durable, replay-safe maintenance cursor. Provider work is never represented as coding progress. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS summary_rewrite_maintenance (
    scope_key TEXT PRIMARY KEY REFERENCES summary_scopes(scope_key) ON DELETE CASCADE,
    epoch INTEGER NOT NULL,
    completed_turn_cursor INTEGER NOT NULL DEFAULT 0,
    claimed_at TEXT,
    retry_after TEXT,
    last_error TEXT
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_summary_rewrite_retry
    ON summary_rewrite_maintenance(retry_after, claimed_at)`;
});
