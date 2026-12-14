import type { OrchestrationThread, PreparedHandoffPacket } from "@synara/contracts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@synara/contracts";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { SummaryStoreRepository } from "../persistence/Services/SummaryStore.ts";
import { SummaryRewriteMaintenance } from "../retention/Services/SummaryRewriteMaintenance.ts";
import { protectArchive } from "../persistence/Layers/NativeArchive.ts";
import { buildHandoffPacket } from "./handoffPacket.ts";
import { listPriorTranscriptMessages } from "./handoff.ts";

/** Capture services once: dispatch fibers do not inherit the layer-construction environment. */
export const makeHandoffContextLoader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const summaries = yield* SummaryStoreRepository;
  const maintenance = yield* Effect.serviceOption(SummaryRewriteMaintenance);
  return (input: {
    readonly thread: Omit<OrchestrationThread, "activities">;
    readonly boundaryMessageId: string | undefined;
    readonly currentRequest: string;
    readonly reservedChars: number;
  }) =>
    Effect.all({
      project: Option.match(maintenance, {
        onNone: () => Effect.succeed<"refreshed" | "unchanged" | "fallback">("unchanged"),
        onSome: (service) =>
          service.refresh({ kind: "project", projectId: input.thread.projectId }),
      }),
      chat: Option.match(maintenance, {
        onNone: () => Effect.succeed<"refreshed" | "unchanged" | "fallback">("unchanged"),
        onSome: (service) =>
          service.refresh({
            kind: "chat",
            projectId: input.thread.projectId,
            threadId: input.thread.id,
          }),
      }),
    }).pipe(
      Effect.andThen((refreshStatus) =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const { thread } = input;
              const projectSummary = yield* summaries.get({
                kind: "project",
                projectId: thread.projectId,
              });
              const chatSummary = yield* summaries.get({
                kind: "chat",
                projectId: thread.projectId,
                threadId: thread.id,
              });
              const watermarks = yield* sql<{
                orchestrationSequence: number;
                captureSequence: number;
              }>`SELECT
      COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'), 0) AS "orchestrationSequence",
      COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'native_captures'), 0) AS "captureSequence"`;
              const through = chatSummary.current?.processedThrough;
              // Count real uncovered chat sources, never gaps in globally allocated sequence numbers.
              const counts = yield* sql<{ count: number }>`SELECT COUNT(*) AS count FROM (
      SELECT 'event:' || refs.event_id AS source_id
      FROM summary_source_refs AS refs
      JOIN summary_candidates AS candidate ON candidate.candidate_id = refs.owner_id
      JOIN summary_scopes AS scope ON scope.scope_key = candidate.scope_key
        AND scope.project_id = ${thread.projectId} AND scope.thread_id = ${thread.id}
      WHERE refs.owner_kind = 'candidate' AND candidate.epoch = ${chatSummary.epoch}
        AND candidate.state = 'pending' AND refs.event_id IS NOT NULL
      UNION
      SELECT 'capture:' || refs.capture_id AS source_id
      FROM summary_source_refs AS refs
      JOIN summary_candidates AS candidate ON candidate.candidate_id = refs.owner_id
      JOIN summary_scopes AS scope ON scope.scope_key = candidate.scope_key
        AND scope.project_id = ${thread.projectId} AND scope.thread_id = ${thread.id}
      WHERE refs.owner_kind = 'candidate' AND candidate.epoch = ${chatSummary.epoch}
        AND candidate.state = 'pending' AND refs.capture_id IS NOT NULL
      UNION
      SELECT 'event:' || event_id AS source_id FROM orchestration_events
      WHERE aggregate_kind = 'thread' AND stream_id = ${thread.id}
        AND sequence > ${through?.orchestrationSequence ?? 0}
      UNION
      SELECT 'capture:' || capture_id AS source_id FROM native_captures
      WHERE project_id = ${thread.projectId} AND thread_id = ${thread.id}
        AND capture_sequence > ${through?.captureSequence ?? 0}
      UNION
      -- A classified section may carry its job's full watermark before the
      -- job has reached its final section. Count the remaining source events
      -- themselves, deduplicating them against pending candidate references.
      SELECT 'event:' || event.event_id AS source_id
      FROM retention_jobs AS job
      JOIN orchestration_events AS event ON event.stream_id = job.thread_id
      WHERE job.thread_id = ${thread.id} AND job.done = 0
        AND ((job.reason <> 'coding-turn' AND event.sequence = job.boundary_sequence)
          OR (job.reason = 'coding-turn' AND event.sequence >= job.source_sequence
            AND event.sequence <= job.through_sequence AND (
              (event.event_type = 'thread.message-sent' AND json_extract(event.payload_json, '$.streaming') = 0
                AND json_extract(event.payload_json, '$.role') IN ('user', 'assistant') AND (
                  json_extract(event.payload_json, '$.turnId') = job.turn_id OR (
                    json_extract(event.payload_json, '$.role') = 'user'
                    AND json_extract(event.payload_json, '$.turnId') IS NULL
                    AND event.sequence < job.boundary_sequence
                    AND event.sequence > COALESCE((SELECT MAX(previous.sequence)
                      FROM orchestration_events AS previous
                      WHERE previous.stream_id = job.thread_id
                        AND previous.sequence < job.boundary_sequence
                        AND previous.event_type = 'thread.activity-appended'
                        AND json_extract(previous.payload_json, '$.activity.kind') = 'turn.completed'), 0))))
              OR (event.event_type = 'thread.activity-appended'
                AND json_extract(event.payload_json, '$.activity.kind') = 'tool.completed'
                AND json_extract(event.payload_json, '$.activity.turnId') = job.turn_id))))
    )`;
              const messages = listPriorTranscriptMessages(thread, input.boundaryMessageId);
              const packet: PreparedHandoffPacket = yield* Effect.try({
                try: () =>
                  buildHandoffPacket({
                    projectId: thread.projectId,
                    threadId: thread.id,
                    sourceWatermark: watermarks[0]!,
                    projectSummary: {
                      revision: projectSummary.current,
                      refresh:
                        refreshStatus.project === "fallback"
                          ? "failed"
                          : projectSummary.current
                            ? refreshStatus.project === "refreshed"
                              ? "current"
                              : "stale"
                            : "unavailable",
                    },
                    chatSummary: {
                      revision: chatSummary.current,
                      refresh:
                        refreshStatus.chat === "fallback"
                          ? "failed"
                          : chatSummary.current
                            ? refreshStatus.chat === "refreshed"
                              ? "current"
                              : "stale"
                            : "unavailable",
                    },
                    objective: thread.goal?.trim()
                      ? {
                          revisionId: null,
                          text: thread.goal,
                          status: thread.goalBlockedAt
                            ? "blocked"
                            : thread.goalPausedAt
                              ? "paused"
                              : "active",
                        }
                      : null,
                    recentMessages: messages.slice(-12).map((message) => ({
                      threadId: thread.id,
                      messageId: message.id,
                      role: message.role === "assistant" ? "assistant" : "user",
                      text: message.text,
                    })),
                    earlierMessageCount: Math.max(0, messages.length - 12),
                    currentRequest: input.currentRequest,
                    maxInputChars: PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
                    reservedChars: input.reservedChars,
                    unsummarizedSources: counts[0]!.count,
                  }),
                catch: () => new Error("Invalid handoff context input."),
              });
              return packet;
            }),
          )
          .pipe(protectArchive("HandoffContext.load")),
      ),
    );
});
