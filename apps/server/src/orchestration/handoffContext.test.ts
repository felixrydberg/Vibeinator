import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  ProjectId,
  ThreadId,
  type InformationScope,
  type OrchestrationThread,
} from "@synara/contracts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { SummaryStoreRepositoryLive } from "../persistence/Layers/SummaryStore.ts";
import { SummaryStoreRepository } from "../persistence/Services/SummaryStore.ts";
import { NativeArchiveRepositoryLive } from "../persistence/Layers/NativeArchive.ts";
import { SummaryRewriteMaintenance } from "../retention/Services/SummaryRewriteMaintenance.ts";
import { makeHandoffContextLoader } from "./handoffContext.ts";

const projectId = ProjectId.makeUnsafe("project");
const threadId = ThreadId.makeUnsafe("thread");

describe("handoff context refresh gate", () => {
  it("keeps independent scope fallback statuses and the latest request in the frozen packet", async () => {
    const maintenance = {
      start: Effect.void,
      drain: Effect.void,
      refresh: (scope: InformationScope) =>
        Effect.succeed(scope.kind === "project" ? ("fallback" as const) : ("refreshed" as const)),
    };
    const program = Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
        VALUES ('project','Fixture','/work/project','[]','2026-01-01','2026-01-01')`;
      yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
        VALUES ('thread','project','Fixture','2026-01-01','2026-01-01')`;
      const summaries = yield* SummaryStoreRepository;
      const chatScope = { kind: "chat" as const, projectId, threadId };
      const chatState = yield* summaries.get(chatScope);
      const scopeRows = yield* sql<{
        scopeKey: string;
      }>`SELECT scope_key AS scopeKey FROM summary_scopes
        WHERE project_id = ${projectId} AND thread_id = ${threadId}`;
      const event = (eventId: string, sequence: number) =>
        sql`INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
           command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
          VALUES (${eventId}, 'thread', 'thread', ${sequence}, 'thread.message-sent', '2026-01-01',
            NULL, NULL, NULL, 'user', ${JSON.stringify({ role: "assistant", streaming: false, text: eventId })}, '{}')`;
      yield* event("covered-event", 1);
      yield* event("uncovered-event", 2);
      yield* sql`INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
        VALUES ('prior-user', 'thread', 'thread', 3, 'thread.message-sent', '2026-01-01',
          NULL, NULL, NULL, 'user', ${JSON.stringify({ role: "user", streaming: false, text: "prior" })}, '{}'),
          ('previous-terminal', 'thread', 'thread', 4, 'thread.activity-appended', '2026-01-01',
            NULL, NULL, NULL, 'server', ${JSON.stringify({ activity: { kind: "turn.completed", turnId: "previous-turn", payload: { state: "completed" } } })}, '{}'),
          ('current-user', 'thread', 'thread', 5, 'thread.message-sent', '2026-01-01',
            NULL, NULL, NULL, 'user', ${JSON.stringify({ role: "user", streaming: false, text: "current" })}, '{}'),
          ('current-terminal', 'thread', 'thread', 6, 'thread.activity-appended', '2026-01-01',
            NULL, NULL, NULL, 'server', ${JSON.stringify({ activity: { kind: "turn.completed", turnId: "current-turn", payload: { state: "completed" } } })}, '{}')`;
      const revisionId = "chat-summary-1";
      yield* sql`INSERT INTO summary_revisions
        (revision_id, scope_key, epoch, revision, record_json)
        VALUES (${revisionId}, ${scopeRows[0]!.scopeKey}, ${chatState.epoch}, 1, ${JSON.stringify({
          schemaVersion: 1,
          revisionId,
          scope: chatScope,
          revision: 1,
          previousRevisionId: null,
          text: "existing summary",
          sources: [],
          processedThrough: { orchestrationSequence: 6, captureSequence: 0 },
          generation: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        })})`;
      yield* sql`UPDATE summary_scopes SET head_revision_id = ${revisionId}
        WHERE project_id = ${projectId} AND thread_id = ${threadId}`;
      const candidate = (candidateId: string) =>
        sql`INSERT INTO summary_candidates
          (candidate_id, scope_key, epoch, state, input_fingerprint, record_json)
          SELECT ${candidateId}, scope_key, epoch, 'pending', ${candidateId}, '{}'
          FROM summary_scopes WHERE project_id = ${projectId} AND thread_id = ${threadId}`;
      yield* candidate("pending-one");
      yield* candidate("pending-two");
      yield* sql`INSERT INTO summary_source_refs
        (owner_kind, owner_id, source_key, source_thread_id, capture_id, event_id)
        VALUES ('candidate', 'pending-one', 'same-source', ${threadId}, NULL, 'covered-event'),
          ('candidate', 'pending-two', 'same-source', ${threadId}, NULL, 'covered-event')`;
      yield* sql`INSERT INTO retention_jobs
        (job_key, thread_id, reason, boundary_sequence, through_sequence)
        VALUES ('unfinished-job', ${threadId}, 'coding-turn', 6, 6)`;
      // The fixture's auto-created jobs represent already-consumed turns; keep
      // only the explicit unfinished job for the omission assertion.
      yield* sql`UPDATE retention_jobs SET done = 1 WHERE job_key <> 'unfinished-job'`;
      const load = yield* makeHandoffContextLoader;
      return yield* load({
        thread: {
          id: threadId,
          projectId,
          title: "Fixture",
          messages: [
            {
              id: "message-1",
              role: "user",
              text: "latest user request",
              streaming: false,
              source: "native",
            },
          ],
          goal: "Finish the durable handoff",
          goalPausedAt: null,
          goalBlockedAt: "2026-01-02T00:00:00.000Z",
        } as unknown as Omit<OrchestrationThread, "activities">,
        boundaryMessageId: undefined,
        currentRequest: "latest request wins",
        reservedChars: 0,
      });
    }).pipe(
      Effect.provide(Layer.succeed(SummaryRewriteMaintenance, maintenance)),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(NativeArchiveRepositoryLive),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    const packet = await Effect.runPromise(program);
    expect(packet.currentRequest).toBe("latest request wins");
    expect(packet.projectSummary.refresh).toBe("failed");
    expect(packet.chatSummary.refresh).toBe("current");
    expect(packet.projectSummary.revisionId).toBeNull();
    expect(packet.chatSummary.revisionId).toBe("chat-summary-1");
    expect(packet.omissions.unsummarizedSources).toBe(2);
    expect(packet.objective).toMatchObject({
      revisionId: null,
      text: "Finish the durable handoff",
      status: "blocked",
    });
  });
});
