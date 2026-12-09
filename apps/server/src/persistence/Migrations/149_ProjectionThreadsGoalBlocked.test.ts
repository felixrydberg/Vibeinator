import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";

it.effect("reloads blocked evidence distinctly from a user pause", () =>
  Effect.acquireUseRelease(
    Effect.promise(async () => join(await mkdtemp(join(tmpdir(), "vibe-goal-")), "state.sqlite")),
    (filename) =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* runMigrations({ toMigrationInclusive: 149 });
            yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, goal, goal_paused_at, goal_blocked_at, goal_blocked_evidence, goal_revision_id, created_at, updated_at) VALUES ('blocked', 'project', 'Blocked', 'objective', '2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00.000Z', 'same blocker observed three times', 'cmd-goal-refresh', '2026-12-08T09:00:00.000Z', '2026-12-08T10:00:00.000Z')`;
            yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, goal, goal_paused_at, created_at, updated_at) VALUES ('paused', 'project', 'Paused', 'objective', '2026-12-08T10:00:00.000Z', '2026-12-08T09:00:00.000Z', '2026-12-08T10:00:00.000Z')`;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename }))),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{
              threadId: string;
              paused: string | null;
              blockedAt: string | null;
              evidence: string | null;
              revision: string | null;
            }>`SELECT thread_id AS "threadId", goal_paused_at AS paused, goal_blocked_at AS "blockedAt", goal_blocked_evidence AS "evidence", goal_revision_id AS revision FROM projection_threads WHERE thread_id IN ('blocked', 'paused') ORDER BY thread_id`;
            assert.deepStrictEqual(rows, [
              {
                threadId: "blocked",
                paused: "2026-12-08T10:00:00.000Z",
                blockedAt: "2026-12-08T10:00:00.000Z",
                evidence: "same blocker observed three times",
                revision: "cmd-goal-refresh",
              },
              {
                threadId: "paused",
                paused: "2026-12-08T10:00:00.000Z",
                blockedAt: null,
                evidence: null,
                revision: null,
              },
            ]);
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename }))),
        );
      }),
    (filename) => Effect.promise(() => rm(filename, { force: true })),
  ),
);
