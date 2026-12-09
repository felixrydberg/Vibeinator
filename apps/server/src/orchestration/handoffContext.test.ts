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
    expect(packet.chatSummary.refresh).toBe("unavailable");
    expect(packet.projectSummary.revisionId).toBeNull();
    expect(packet.chatSummary.revisionId).toBeNull();
    expect(packet.objective).toMatchObject({
      revisionId: null,
      text: "Finish the durable handoff",
      status: "blocked",
    });
  });
});
