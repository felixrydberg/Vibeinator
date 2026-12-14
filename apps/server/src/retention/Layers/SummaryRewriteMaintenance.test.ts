import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  DurableSummaryRevision,
  OrchestrationEvent,
  ProjectId,
  ThreadId,
  type DecisionResult,
} from "@synara/contracts";
import { DecisionEngine } from "../../decisionEngine/Services/DecisionEngine.ts";
import * as NodeSqliteClient from "../../persistence/NodeSqliteClient.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SummaryStoreRepositoryLive } from "../../persistence/Layers/SummaryStore.ts";
import { SummaryStoreRepository } from "../../persistence/Services/SummaryStore.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  SummaryRewrite,
  type SummaryRewriteRequest,
  type SummaryRewriteShape,
} from "../Services/SummaryRewrite.ts";
import { SummaryRewriteMaintenance } from "../Services/SummaryRewriteMaintenance.ts";
import { RetentionClassificationLive } from "./RetentionClassification.ts";
import { RetentionClassification } from "../Services/RetentionClassification.ts";
import { SummaryRewriteMaintenanceLive } from "./SummaryRewriteMaintenance.ts";
import { TextGenerationError } from "../../git/Errors.ts";

const time = "2026-11-10T12:00:00.000Z";
const fallback: DecisionResult = {
  status: "fallback",
  reason: "unavailable",
  retainInformation: true,
};

const append = (id: string, type: string, payload: unknown) =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore;
    return yield* events.append(
      Schema.decodeUnknownSync(OrchestrationEvent)({
        sequence: 0,
        eventId: id,
        aggregateKind: "thread",
        aggregateId: "chat",
        occurredAt: time,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type,
        payload,
      }),
    );
  });

const seedTurns = (count: number) =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at)
    VALUES ('project','Fixture','/work/project','[]',${time},${time})`;
    yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at)
    VALUES ('chat','project','Fixture',${time},${time})`;
    yield* sql`UPDATE projection_threads SET model_selection_json = ${JSON.stringify({ provider: "codex", instanceId: "codex", model: "test" })}
    WHERE thread_id = 'chat'`;
    for (let turn = 1; turn <= count; turn++) {
      yield* append(`message-${turn}`, "thread.message-sent", {
        threadId: "chat",
        messageId: `message-${turn}`,
        role: "assistant",
        text: `Turn ${turn} durable architecture fact`,
        turnId: `turn-${turn}`,
        streaming: false,
        createdAt: time,
        updatedAt: time,
      });
      yield* append(`terminal-${turn}`, "thread.activity-appended", {
        threadId: "chat",
        activity: {
          id: `terminal-${turn}`,
          kind: "turn.completed",
          summary: "Terminal",
          tone: "info",
          turnId: `turn-${turn}`,
          payload: { state: "completed" },
          createdAt: time,
        },
      });
    }
  });

const seedFiveTurns = seedTurns(5);

const seedLargeTwoTurnHistory = Effect.gen(function* () {
  yield* seedTurns(1);
  yield* append("large-message", "thread.message-sent", {
    threadId: "chat",
    messageId: "large-message",
    role: "assistant",
    text: "Durable architecture fact ".repeat(16_000),
    turnId: "turn-large",
    streaming: false,
    createdAt: time,
    updatedAt: time,
  });
  yield* append("large-terminal", "thread.activity-appended", {
    threadId: "chat",
    activity: {
      id: "large-terminal",
      kind: "turn.completed",
      summary: "Terminal",
      tone: "info",
      turnId: "turn-large",
      payload: { state: "completed" },
      createdAt: time,
    },
  });
});

describe("summary rewrite maintenance", () => {
  it("reports fallback after a partial forced refresh and leaves the next batch pending", async () => {
    const program = Effect.gen(function* () {
      yield* seedTurns(105);
      yield* (yield* RetentionClassification).drain;
      const result = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      const sql = yield* SqlClient.SqlClient;
      expect(result).toBe("fallback");
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(1);
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(110);
      expect(
        (yield* sql<{
          cursor: number;
        }>`SELECT completed_turn_cursor AS cursor FROM summary_rewrite_maintenance WHERE scope_key = (SELECT scope_key FROM summary_scopes WHERE thread_id = 'chat')`)[0]!
          .cursor,
      ).toBe(210);
      expect(
        (yield* sql<{
          lastError: string | null;
        }>`SELECT last_error AS lastError FROM summary_rewrite_maintenance WHERE scope_key = (SELECT scope_key FROM summary_scopes WHERE thread_id = 'chat')`)[0]!
          .lastError,
      ).toBeNull();
      expect(
        (yield* sql<{
          continuation: number;
        }>`SELECT json_extract(record_json, '$.continuationPending') AS continuation
          FROM summary_revisions AS revision JOIN summary_scopes AS scope ON scope.head_revision_id = revision.revision_id
          WHERE scope.thread_id = 'chat'`)[0]!.continuation,
      ).toBe(1);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(
        Layer.succeed(SummaryRewrite, {
          rewrite: (input: SummaryRewriteRequest) =>
            Effect.succeed({
              text: "Batch summary",
              sources: input.candidates.flatMap((candidate) => candidate.sources),
              candidateIds: input.candidates.map((candidate) => candidate.candidateId),
            }),
        }),
      ),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  }, 30_000);

  it("drains more than one batch per scope without stranding older pending candidates", async () => {
    const batches: number[] = [];
    const program = Effect.gen(function* () {
      yield* seedTurns(105);
      yield* (yield* RetentionClassification).drain;
      const sql = yield* SqlClient.SqlClient;
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(210);
      yield* (yield* SummaryRewriteMaintenance).drain;
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(0);
      expect(batches.toSorted((a, b) => a - b)).toEqual([5, 5, 100, 100]);
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(4);
      yield* (yield* SummaryRewriteMaintenance).drain;
      expect(batches).toHaveLength(4);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(
        Layer.succeed(SummaryRewrite, {
          rewrite: (input: SummaryRewriteRequest) => {
            batches.push(input.candidates.length);
            return Effect.succeed({
              text: "Batch summary",
              sources: input.candidates.flatMap((candidate) => candidate.sources),
              candidateIds: input.candidates.map((candidate) => candidate.candidateId),
            });
          },
        }),
      ),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  }, 30_000);

  it("drains five classified coding turns into project and chat revisions", async () => {
    const inputs: Array<{ scope: string; material: string }> = [];
    const rewrite = {
      rewrite: (input: SummaryRewriteRequest) => {
        inputs.push({
          scope: input.candidates[0]?.scope.kind ?? "unknown",
          material: JSON.stringify(input.candidates),
        });
        return Effect.succeed({
          text: `Summary for ${input.candidates[0]?.scope.kind}`,
          sources: input.candidates.flatMap((candidate) => candidate.sources),
          candidateIds: input.candidates.map((candidate) => candidate.candidateId),
        });
      },
    };
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      const sql = yield* SqlClient.SqlClient;
      yield* (yield* SummaryRewriteMaintenance).drain;
      expect(inputs).toHaveLength(0);
      yield* (yield* RetentionClassification).drain;
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM retention_jobs WHERE done = 1`)[0]!.count,
      ).toBe(5);
      yield* (yield* SummaryRewriteMaintenance).drain;
      const revisions = yield* sql<{ scopeKey: string; json: string }>`
        SELECT scope_key AS scopeKey, record_json AS json FROM summary_revisions ORDER BY sequence`;
      const candidates = yield* sql<{
        state: string;
      }>`SELECT state FROM summary_candidates ORDER BY candidate_id`;
      expect(revisions).toHaveLength(2);
      expect(
        revisions
          .map(
            (row) =>
              Schema.decodeUnknownSync(DurableSummaryRevision)(JSON.parse(row.json)).scope.kind,
          )
          .sort(),
      ).toEqual(["chat", "project"]);
      expect(candidates).toHaveLength(10);
      expect(candidates.every((row) => row.state === "consumed")).toBe(true);
      expect(inputs).toHaveLength(2);
      expect(inputs.map((input) => input.scope).sort()).toEqual(["chat", "project"]);
      expect(
        inputs.every((input) => input.material.includes("Turn 1 durable architecture fact")),
      ).toBe(true);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("does not count four pre-scope rollback jobs toward either cadence", async () => {
    const rewrites: string[] = [];
    const program = Effect.gen(function* () {
      yield* seedTurns(4);
      const rollback = yield* append("rollback-before-scopes", "thread.conversation-rolled-back", {
        threadId: "chat",
        messageId: "message-4",
        numTurns: 1,
      });
      const sql = yield* SqlClient.SqlClient;
      // These scopes are deliberately created after the rollback. Their
      // trigger fence is therefore empty; maintenance must derive the fence
      // from the durable event log instead of counting old completed jobs.
      const summaries = yield* SummaryStoreRepository;
      yield* summaries.get({ kind: "project", projectId: ProjectId.makeUnsafe("project") });
      yield* summaries.get({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      yield* append("fresh-message", "thread.message-sent", {
        threadId: "chat",
        messageId: "fresh-message",
        role: "assistant",
        text: "Fresh durable architecture fact",
        turnId: "fresh-turn",
        streaming: false,
        createdAt: time,
        updatedAt: time,
      });
      yield* append("fresh-terminal", "thread.activity-appended", {
        threadId: "chat",
        activity: {
          id: "fresh-terminal",
          kind: "turn.completed",
          summary: "Terminal",
          tone: "info",
          turnId: "fresh-turn",
          payload: { state: "completed" },
          createdAt: time,
        },
      });
      yield* (yield* RetentionClassification).drain;
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM retention_jobs
          WHERE done = 1 AND boundary_sequence > ${rollback.sequence}
            AND project_epoch = 1 AND chat_epoch = 1`)[0]!.count,
      ).toBe(1);
      yield* (yield* SummaryRewriteMaintenance).drain;
      expect(rewrites).toEqual([]);
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(0);
      const maintenance = yield* sql<{
        cursor: number;
        claimedAt: string | null;
      }>`SELECT completed_turn_cursor AS cursor, claimed_at AS claimedAt
        FROM summary_rewrite_maintenance ORDER BY scope_key`;
      expect(maintenance).toHaveLength(2);
      expect(maintenance.every((row) => row.cursor >= rollback.sequence)).toBe(true);
      expect(maintenance.every((row) => row.claimedAt === null)).toBe(true);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(
        Layer.succeed(SummaryRewrite, {
          rewrite: (input: SummaryRewriteRequest) => {
            rewrites.push(input.candidates[0]?.scope.kind ?? "unknown");
            return Effect.succeed({
              text: "Unexpected rewrite",
              sources: input.candidates.flatMap((candidate) => candidate.sources),
              candidateIds: input.candidates.map((candidate) => candidate.candidateId),
            });
          },
        }),
      ),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("keeps a newer claim when generation fails after claim takeover", async () => {
    let takeOverClaim = true;
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      yield* Effect.result((yield* SummaryRewriteMaintenance).drain);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ claimedAt: string | null; retryAfter: string | null }>`
        SELECT claimed_at AS claimedAt, retry_after AS retryAfter FROM summary_rewrite_maintenance`;
      expect(rows.filter((row) => row.claimedAt === "newer-claim")).toHaveLength(1);
      expect(rows.filter((row) => row.retryAfter !== null)).toHaveLength(0);
      yield* sql`UPDATE summary_rewrite_maintenance SET claimed_at = NULL, retry_after = NULL`;
      yield* Effect.result((yield* SummaryRewriteMaintenance).drain);
      const retried = yield* sql<{ retryAfter: string | null }>`
        SELECT retry_after AS retryAfter FROM summary_rewrite_maintenance`;
      expect(retried.filter((row) => row.retryAfter !== null)).toHaveLength(1);
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(0);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(
        Layer.succeed(SummaryRewrite, {
          rewrite: (input: SummaryRewriteRequest) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              if (takeOverClaim) {
                takeOverClaim = false;
                yield* sql`UPDATE summary_rewrite_maintenance SET claimed_at = 'newer-claim' WHERE claimed_at IS NOT NULL`;
              }
              return yield* Effect.fail(new Error("provider unavailable") as never);
            }),
        } as unknown as SummaryRewriteShape),
      ),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("releases a SQLite claim on provider interruption for an immediate retry", async () => {
    let interruptGeneration = true;
    const enteredGeneration = Deferred.makeUnsafe<void>();
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      const sql = yield* SqlClient.SqlClient;
      const pendingBefore = yield* sql<{ candidateId: string }>`
        SELECT candidate_id AS candidateId FROM summary_candidates WHERE state = 'pending' ORDER BY candidate_id`;
      const maintenanceFiber = yield* Effect.forkChild((yield* SummaryRewriteMaintenance).drain);
      yield* Deferred.await(enteredGeneration);

      yield* Fiber.interrupt(maintenanceFiber);

      const released = yield* sql<{
        claimedAt: string | null;
        retryAfter: string | null;
      }>`SELECT claimed_at AS claimedAt, retry_after AS retryAfter FROM summary_rewrite_maintenance`;
      expect(released.every((row) => row.claimedAt === null && row.retryAfter === null)).toBe(true);
      const pendingAfterInterrupt = yield* sql<{ candidateId: string }>`
        SELECT candidate_id AS candidateId FROM summary_candidates WHERE state = 'pending' ORDER BY candidate_id`;
      expect(pendingAfterInterrupt).toEqual(pendingBefore);

      interruptGeneration = false;
      yield* (yield* SummaryRewriteMaintenance).drain;
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(0);
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(2);
      const releasedAfterRetry = yield* sql<{
        claimedAt: string | null;
        retryAfter: string | null;
      }>`SELECT claimed_at AS claimedAt, retry_after AS retryAfter FROM summary_rewrite_maintenance`;
      expect(
        releasedAfterRetry.every((row) => row.claimedAt === null && row.retryAfter === null),
      ).toBe(true);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(
        Layer.succeed(SummaryRewrite, {
          rewrite: (input: SummaryRewriteRequest) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(enteredGeneration, undefined);
              if (interruptGeneration) yield* Effect.never;
              return {
                text: "retried summary",
                sources: input.candidates.flatMap((candidate) => candidate.sources),
                candidateIds: input.candidates.map((candidate) => candidate.candidateId),
              };
            }),
        }),
      ),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  }, 30_000);

  it("rejects a partial provider batch without consuming candidates or advancing revisions", async () => {
    const rewrite = {
      rewrite: (input: SummaryRewriteRequest) =>
        Effect.succeed({
          text: "partial",
          sources: input.candidates[0]?.sources ?? [],
          candidateIds: input.candidates.slice(0, 1).map((candidate) => candidate.candidateId),
        }),
    } satisfies SummaryRewriteShape;
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      yield* (yield* SummaryRewriteMaintenance).drain;
      const sql = yield* SqlClient.SqlClient;
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(0);
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(10);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("forces only the requested chat scope despite the cadence gate", async () => {
    const scopes: string[] = [];
    const rewrite = {
      rewrite: (input: SummaryRewriteRequest) => {
        scopes.push(input.candidates[0]?.scope.kind ?? "unknown");
        return Effect.succeed({
          text: "forced chat summary",
          sources: input.candidates.flatMap((candidate) => candidate.sources),
          candidateIds: input.candidates.map((candidate) => candidate.candidateId),
        });
      },
    } satisfies SummaryRewriteShape;
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE summary_rewrite_maintenance SET completed_turn_cursor = 999`;
      const result = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      expect(result).toBe("refreshed");
      expect(scopes).toEqual(["chat"]);
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(1);
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(5);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("defers a forced refresh while retention classification is unfinished", async () => {
    const rewrite = {
      rewrite: (input: SummaryRewriteRequest) =>
        Effect.succeed({
          text: "Unexpected rewrite",
          sources: input.candidates.flatMap((candidate) => candidate.sources),
          candidateIds: input.candidates.map((candidate) => candidate.candidateId),
        }),
    } satisfies SummaryRewriteShape;
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE retention_jobs SET done = 0`;
      const result = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      expect(result).toBe("fallback");
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(0);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("revalidates retention jobs after generation before consuming a batch", async () => {
    let generated = false;
    let publishUnfinishedJob: () => Effect.Effect<void> = () => Effect.void;
    const rewrite = {
      rewrite: (input: SummaryRewriteRequest) =>
        Effect.gen(function* () {
          generated = true;
          yield* publishUnfinishedJob();
          return {
            text: "Deferred summary",
            sources: input.candidates.flatMap((candidate) => candidate.sources),
            candidateIds: input.candidates.map((candidate) => candidate.candidateId),
          };
        }),
    } satisfies SummaryRewriteShape;
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      const sql = yield* SqlClient.SqlClient;
      publishUnfinishedJob = () =>
        sql`UPDATE retention_jobs SET done = 0
          WHERE job_key = (SELECT job_key FROM retention_jobs ORDER BY boundary_sequence LIMIT 1)`.pipe(
          Effect.orDie,
          Effect.asVoid,
        );
      const result = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      expect(generated).toBe(true);
      expect(result).toBe("fallback");
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(0);
      expect(
        (yield* sql<{
          claimedAt: string | null;
        }>`SELECT claimed_at AS claimedAt FROM summary_rewrite_maintenance`)[0]!.claimedAt,
      ).toBeNull();
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("returns fallback and preserves pending state when forced refresh fails", async () => {
    const rewrite = {
      rewrite: () =>
        Effect.fail(
          new TextGenerationError({ operation: "rewriteSummary", detail: "provider unavailable" }),
        ),
    } satisfies SummaryRewriteShape;
    const program = Effect.gen(function* () {
      yield* seedFiveTurns;
      yield* (yield* RetentionClassification).drain;
      const result = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      expect(result).toBe("fallback");
      const deferred = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      expect(deferred).toBe("fallback");
      const sql = yield* SqlClient.SqlClient;
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_revisions`)[0]!.count,
      ).toBe(0);
      expect(
        (yield* sql<{
          count: number;
        }>`SELECT COUNT(*) AS count FROM summary_candidates WHERE state = 'pending'`)[0]!.count,
      ).toBe(10);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  });

  it("continues a forced partial below cadence after fewer than five turns", async () => {
    const rewrite = {
      rewrite: (input: SummaryRewriteRequest) =>
        Effect.succeed({
          text: "Batch summary",
          sources: input.candidates
            .flatMap((candidate) => candidate.sources)
            .filter(
              (source, index, sources) =>
                sources.findIndex((other) => JSON.stringify(other) === JSON.stringify(source)) ===
                index,
            ),
          candidateIds: input.candidates.map((candidate) => candidate.candidateId),
        }),
    } satisfies SummaryRewriteShape;
    const program = Effect.gen(function* () {
      yield* seedLargeTwoTurnHistory;
      yield* (yield* RetentionClassification).drain;
      const result = yield* (yield* SummaryRewriteMaintenance).refresh({
        kind: "chat",
        projectId: ProjectId.makeUnsafe("project"),
        threadId: ThreadId.makeUnsafe("chat"),
      });
      expect(result).toBe("fallback");
      const sql = yield* SqlClient.SqlClient;
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_candidates AS candidate
          JOIN summary_scopes AS scope ON scope.scope_key = candidate.scope_key
          WHERE scope.thread_id = 'chat' AND candidate.state = 'pending'`)[0]!.count,
      ).toBeGreaterThan(0);
      expect(
        (yield* sql<{
          continuation: number;
        }>`SELECT json_extract(record_json, '$.continuationPending') AS continuation
          FROM summary_revisions AS revision JOIN summary_scopes AS scope ON scope.head_revision_id = revision.revision_id
          WHERE scope.thread_id = 'chat'`)[0]!.continuation,
      ).toBe(1);
      yield* (yield* SummaryRewriteMaintenance).drain;
      expect(
        (yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM summary_candidates AS candidate
          JOIN summary_scopes AS scope ON scope.scope_key = candidate.scope_key
          WHERE scope.thread_id = 'chat' AND candidate.state = 'pending'`)[0]!.count,
      ).toBe(0);
    }).pipe(
      Effect.provide(SummaryRewriteMaintenanceLive),
      Effect.provide(RetentionClassificationLive),
      Effect.provide(SummaryStoreRepositoryLive),
      Effect.provide(OrchestrationEventStoreLive),
      Effect.provide(Layer.succeed(SummaryRewrite, rewrite)),
      Effect.provide(Layer.succeed(DecisionEngine, { decide: () => Effect.succeed(fallback) })),
      Effect.provide(ServerSettingsService.layerTest()),
      Effect.provide(NodeSqliteClient.layerMemory()),
    );
    await Effect.runPromise(program);
  }, 30_000);
});
