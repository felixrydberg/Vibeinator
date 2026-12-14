import { Cause, Effect, Layer, Option, Schema } from "effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import {
  ProjectId,
  ThreadId,
  SummaryRevisionId,
  ModelSelection,
  type InformationScope,
} from "@synara/contracts";
import { SummaryStoreRepository } from "../../persistence/Services/SummaryStore.ts";
import { SummaryRewrite } from "../Services/SummaryRewrite.ts";
import { SummaryRewriteMaintenance } from "../Services/SummaryRewriteMaintenance.ts";
import { SUMMARY_REWRITE_CADENCE_TURNS, type SummaryRewriteCandidate } from "../summaryRewrite.ts";
import { hasToolsOffTextGenerationProvider } from "../../git/textGenerationSelection.ts";

interface Work {
  key: string;
  projectId: string;
  threadId: string | null;
  epoch: number;
  headId: string | null;
  cursor: number;
  root: string;
  through: number;
  modelSelectionJson: string | null;
  claimToken: string;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* SummaryStoreRepository;
  const rewrite = yield* SummaryRewrite;
  const lock = yield* Semaphore.make(1);

  const claim = (forcedScope?: InformationScope, force = false) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = new Date().toISOString();
        // Only missing scopes and epoch changes need to derive the durable
        // invalidation fence. Stable rows keep their stored cursor, so the
        // recurring cadence query does not rescan the event log.
        yield* sql`INSERT INTO summary_rewrite_maintenance(scope_key, epoch, completed_turn_cursor)
        SELECT scope.scope_key, scope.epoch, MAX(scope.last_invalidation_sequence,
          COALESCE((SELECT MAX(event.sequence) FROM orchestration_events AS event
            WHERE ((event.aggregate_kind = 'thread'
                AND event.event_type IN ('thread.reverted', 'thread.conversation-rolled-back', 'thread.deleted')
                AND ((scope.thread_id IS NOT NULL AND event.stream_id = scope.thread_id)
                  OR (scope.thread_id IS NULL AND EXISTS (SELECT 1 FROM projection_threads AS fence_thread
                    WHERE fence_thread.thread_id = event.stream_id AND fence_thread.project_id = scope.project_id))))
              OR (event.aggregate_kind = 'project' AND event.stream_id = scope.project_id
                AND (event.event_type = 'project.deleted'
                  OR (event.event_type = 'project.meta-updated' AND json_type(event.payload_json, '$.workspaceRoot') = 'text'))))), 0))
        FROM summary_scopes AS scope
        WHERE NOT EXISTS (SELECT 1 FROM summary_rewrite_maintenance AS existing
          WHERE existing.scope_key = scope.scope_key AND existing.epoch = scope.epoch)
        ON CONFLICT(scope_key) DO UPDATE SET epoch = excluded.epoch,
          completed_turn_cursor = excluded.completed_turn_cursor, claimed_at = NULL,
          retry_after = NULL, last_error = NULL`;
        const rows = yield* sql<Work>`
        SELECT scope.scope_key AS key, scope.project_id AS "projectId", scope.thread_id AS "threadId",
          scope.epoch, scope.head_revision_id AS "headId", maintenance.completed_turn_cursor AS cursor,
          project.workspace_root AS root,
          COALESCE((SELECT turn_thread.model_selection_json FROM retention_jobs AS latest
            JOIN projection_threads AS turn_thread ON turn_thread.thread_id = latest.thread_id
            WHERE latest.reason = 'coding-turn' AND latest.done = 1 AND turn_thread.project_id = scope.project_id
              AND (scope.thread_id IS NULL OR latest.thread_id = scope.thread_id)
              AND ((scope.thread_id IS NULL AND latest.project_epoch = scope.epoch)
                OR (scope.thread_id IS NOT NULL AND latest.chat_epoch = scope.epoch))
              AND latest.workspace_root = project.workspace_root
            ORDER BY latest.boundary_sequence DESC LIMIT 1),
            (SELECT own_thread.model_selection_json FROM projection_threads AS own_thread WHERE own_thread.thread_id = scope.thread_id)) AS "modelSelectionJson",
          MAX(maintenance.completed_turn_cursor, COALESCE((SELECT MAX(boundary_sequence) FROM retention_jobs AS turns
            JOIN projection_threads AS turn_thread ON turn_thread.thread_id = turns.thread_id
            WHERE turns.reason = 'coding-turn' AND turns.done = 1 AND turn_thread.project_id = scope.project_id
              AND (scope.thread_id IS NULL OR turns.thread_id = scope.thread_id)
              AND ((scope.thread_id IS NULL AND turns.project_epoch = scope.epoch)
                OR (scope.thread_id IS NOT NULL AND turns.chat_epoch = scope.epoch))
              AND turns.workspace_root = project.workspace_root
              AND turns.boundary_sequence > maintenance.completed_turn_cursor), 0)) AS through
        FROM summary_scopes AS scope
        JOIN projection_projects AS project ON project.project_id = scope.project_id AND project.deleted_at IS NULL
        JOIN summary_rewrite_maintenance AS maintenance ON maintenance.scope_key = scope.scope_key
          WHERE (maintenance.retry_after IS NULL OR maintenance.retry_after <= ${now})
          AND (maintenance.claimed_at IS NULL OR julianday(maintenance.claimed_at) < julianday(${now}) - 10.0 / 1440.0)
          AND (${force ? 1 : 0} = 1 OR COALESCE(json_extract((SELECT record_json FROM summary_revisions AS current_revision
            WHERE current_revision.revision_id = scope.head_revision_id), '$.continuationPending'), 0) = 1 OR (SELECT COUNT(*) FROM retention_jobs AS turns
            JOIN projection_threads AS turn_thread ON turn_thread.thread_id = turns.thread_id
            WHERE turns.reason = 'coding-turn' AND turns.done = 1 AND turns.boundary_sequence > maintenance.completed_turn_cursor
              AND turn_thread.project_id = scope.project_id
              AND (scope.thread_id IS NULL OR turns.thread_id = scope.thread_id)
              AND ((scope.thread_id IS NULL AND turns.project_epoch = scope.epoch)
                OR (scope.thread_id IS NOT NULL AND turns.chat_epoch = scope.epoch))
              AND turns.workspace_root = project.workspace_root) >= ${SUMMARY_REWRITE_CADENCE_TURNS})
          AND (${forcedScope?.projectId ?? null} IS NULL OR scope.project_id = ${forcedScope?.projectId ?? null})
          AND (${forcedScope?.kind === "project" ? 1 : 0} = 0 OR scope.thread_id IS NULL)
          AND (${forcedScope?.kind === "chat" ? forcedScope.threadId : null} IS NULL OR scope.thread_id = ${forcedScope?.kind === "chat" ? forcedScope.threadId : null})
          AND EXISTS (SELECT 1 FROM summary_candidates AS candidate
            WHERE candidate.scope_key = scope.scope_key AND candidate.epoch = scope.epoch AND candidate.state = 'pending')
          AND NOT EXISTS (SELECT 1 FROM retention_jobs AS unfinished
            JOIN projection_threads AS unfinished_thread ON unfinished_thread.thread_id = unfinished.thread_id
            WHERE unfinished.done = 0 AND unfinished_thread.project_id = scope.project_id
              AND (scope.thread_id IS NULL OR unfinished.thread_id = scope.thread_id)
              AND (unfinished.workspace_root IS NULL OR unfinished.workspace_root = project.workspace_root))
        ORDER BY scope.scope_key LIMIT 1`;
        const work = rows[0];
        if (!work && forcedScope) {
          const blocked = yield* sql`
            SELECT 1 FROM summary_scopes AS scope
            JOIN summary_rewrite_maintenance AS maintenance ON maintenance.scope_key = scope.scope_key
            JOIN projection_projects AS project ON project.project_id = scope.project_id AND project.deleted_at IS NULL
            WHERE scope.project_id = ${forcedScope.projectId}
              AND (${forcedScope.kind === "project" ? 1 : 0} = 0 OR scope.thread_id IS NULL)
              AND (${forcedScope.kind === "chat" ? forcedScope.threadId : null} IS NULL OR scope.thread_id = ${forcedScope.kind === "chat" ? forcedScope.threadId : null})
              AND EXISTS (SELECT 1 FROM summary_candidates AS candidate
                WHERE candidate.scope_key = scope.scope_key AND candidate.epoch = scope.epoch AND candidate.state = 'pending')
              AND ((maintenance.retry_after IS NOT NULL AND maintenance.retry_after > ${now})
                OR (maintenance.claimed_at IS NOT NULL AND julianday(maintenance.claimed_at) >= julianday(${now}) - 10.0 / 1440.0)
                OR EXISTS (SELECT 1 FROM retention_jobs AS unfinished
                  JOIN projection_threads AS unfinished_thread ON unfinished_thread.thread_id = unfinished.thread_id
                  WHERE unfinished.done = 0 AND unfinished_thread.project_id = scope.project_id
                    AND (scope.thread_id IS NULL OR unfinished.thread_id = scope.thread_id)
                    AND (unfinished.workspace_root IS NULL OR unfinished.workspace_root = project.workspace_root)))
            LIMIT 1`;
          if (blocked.length > 0) return "deferred" as const;
        }
        if (!work) return null;
        const claimed =
          yield* sql`UPDATE summary_rewrite_maintenance SET claimed_at = ${now}, retry_after = NULL
        WHERE scope_key = ${work.key} AND (retry_after IS NULL OR retry_after <= ${now})
          AND (claimed_at IS NULL OR julianday(claimed_at) < julianday(${now}) - 10.0 / 1440.0)
        RETURNING scope_key`;
        return claimed.length === 1 ? { ...work, claimToken: now } : ("deferred" as const);
      }),
    );

  const release = (work: Work, error?: unknown, retry = true) =>
    sql.withTransaction(sql`UPDATE summary_rewrite_maintenance SET claimed_at = NULL,
      retry_after = ${retry ? new Date(Date.now() + 30_000).toISOString() : null},
      last_error = ${error instanceof Error ? error.message.slice(0, 500) : error ? String(error).slice(0, 500) : null}
      WHERE scope_key = ${work.key} AND claimed_at = ${work.claimToken}`);

  let claimedWork: Work | null = null;
  const drainOne = (forcedScope?: InformationScope, force = false) =>
    Effect.gen(function* () {
      const work = yield* claim(forcedScope, force);
      if (work === "deferred") return "deferred" as const;
      if (!work) return false;
      claimedWork = work;
      const scope: InformationScope = work.threadId
        ? {
            kind: "chat",
            projectId: ProjectId.makeUnsafe(work.projectId),
            threadId: ThreadId.makeUnsafe(work.threadId),
          }
        : { kind: "project", projectId: ProjectId.makeUnsafe(work.projectId) };
      const snapshot = yield* store.get(scope);
      const candidates = yield* store.listPending(scope, 100);
      if (candidates.length === 0) {
        claimedWork = null;
        yield* release(work);
        return "skipped" as const;
      }
      const candidateIds = candidates.map((candidate) => candidate.candidateId);
      const sourceRows = yield* sql<{
        candidateId: string;
        text: string;
        sequence: number;
        startOffset: number;
      }>`
      SELECT refs.owner_id AS "candidateId",
        events.sequence, sections.start_offset AS "startOffset",
        substr(CASE sections.field
          WHEN 'message-text' THEN json_quote(json_extract(events.payload_json, '$.text'))
          WHEN 'tool-payload' THEN json_quote(json_extract(events.payload_json, '$.activity.payload'))
          ELSE json_object('goal', json_extract(events.payload_json, '$.goal'),
            'goalStartedAt', json_extract(events.payload_json, '$.goalStartedAt'),
            'goalPausedAt', json_extract(events.payload_json, '$.goalPausedAt'),
            'goalAchievements', json_extract(events.payload_json, '$.goalAchievements'),
            'settledAt', json_extract(events.payload_json, '$.settledAt')) END,
          sections.start_offset + 1, sections.end_offset - sections.start_offset) AS text
      FROM summary_source_refs AS refs JOIN orchestration_events AS events ON events.event_id = refs.event_id
      JOIN retention_sections AS sections ON sections.candidate_id = refs.owner_id
      WHERE refs.owner_kind = 'candidate' AND refs.owner_id IN ${sql.in(candidateIds)}
      ORDER BY events.sequence, sections.start_offset, refs.owner_id`;
      const sourceByCandidate = new Map(sourceRows.map((row) => [row.candidateId, row]));
      const enriched: ReadonlyArray<SummaryRewriteCandidate> = candidates.flatMap((candidate) => {
        const source = sourceByCandidate.get(candidate.candidateId);
        return source === undefined ? [] : [{ ...candidate, sourceText: source.text }];
      });
      if (enriched.length === 0) {
        claimedWork = null;
        yield* release(work, "Pending candidates have no immutable source sections");
        return "skipped" as const;
      }
      if (!work.modelSelectionJson) {
        claimedWork = null;
        yield* release(work, "No coding-turn model selection available");
        return "skipped" as const;
      }
      const selection = Schema.decodeUnknownSync(ModelSelection)(
        JSON.parse(work.modelSelectionJson),
      );
      if (!hasToolsOffTextGenerationProvider(selection.provider)) {
        claimedWork = null;
        yield* release(work, `Unsupported summary rewrite provider: ${selection.provider}`);
        return "skipped" as const;
      }
      const processedThrough = {
        orchestrationSequence: Math.max(
          snapshot.current?.processedThrough.orchestrationSequence ?? 0,
          ...enriched.map((candidate) => candidate.sourceWatermark.orchestrationSequence),
        ),
        captureSequence: Math.max(
          snapshot.current?.processedThrough.captureSequence ?? 0,
          ...enriched.map((candidate) => candidate.sourceWatermark.captureSequence),
        ),
      };
      const generated = yield* rewrite.rewrite({
        current: snapshot.current,
        candidates: enriched,
        processedThrough,
        cwd: work.root,
        modelSelection: selection,
      });
      const consumedCandidateIds = generated.candidateIds;
      if (consumedCandidateIds.length === 0 || consumedCandidateIds.length < enriched.length) {
        claimedWork = null;
        yield* release(work, "Provider did not cite the complete rewrite batch");
        return "skipped" as const;
      }

      const didCommit = yield* sql.withTransaction(
        Effect.gen(function* () {
          const fresh = yield* sql<{
            epoch: number;
            headId: string | null;
            claimedAt: string | null;
          }>`SELECT summary_scopes.epoch, summary_scopes.head_revision_id AS "headId"
          , maintenance.claimed_at AS "claimedAt"
          FROM summary_scopes JOIN summary_rewrite_maintenance AS maintenance USING (scope_key)
          WHERE scope_key = ${work.key}`;
          if (
            !fresh[0] ||
            fresh[0].epoch !== work.epoch ||
            fresh[0].headId !== work.headId ||
            fresh[0].claimedAt !== work.claimToken
          )
            return false;
          // Classification can publish a first candidate after the claim
          // snapshot. Recheck the unfinished-job fence and completed-turn
          // watermark inside the commit transaction before consuming any
          // candidate carrying a full job watermark.
          const retentionState = yield* sql<{
            unfinished: number;
            latestCompletedBoundary: number;
          }>`SELECT
            EXISTS (SELECT 1 FROM retention_jobs AS unfinished
              JOIN projection_threads AS unfinished_thread ON unfinished_thread.thread_id = unfinished.thread_id
              WHERE unfinished.done = 0 AND unfinished_thread.project_id = ${work.projectId}
                AND (${work.threadId === null ? 1 : 0} = 1 OR unfinished.thread_id = ${work.threadId})
                AND (unfinished.workspace_root IS NULL OR unfinished.workspace_root = ${work.root})) AS unfinished,
            COALESCE((SELECT MAX(turns.boundary_sequence) FROM retention_jobs AS turns
              JOIN projection_threads AS turn_thread ON turn_thread.thread_id = turns.thread_id
              WHERE turns.reason = 'coding-turn' AND turns.done = 1
                AND turn_thread.project_id = ${work.projectId}
                AND (${work.threadId === null ? 1 : 0} = 1 OR turns.thread_id = ${work.threadId})
                AND ((${work.threadId === null ? 1 : 0} = 1 AND turns.project_epoch = ${work.epoch})
                  OR (${work.threadId === null ? 1 : 0} = 0 AND turns.chat_epoch = ${work.epoch}))
                AND turns.workspace_root = ${work.root}), 0) AS "latestCompletedBoundary"`;
          if (
            retentionState[0]?.unfinished === 1 ||
            (retentionState[0]?.latestCompletedBoundary ?? 0) > work.through
          ) {
            yield* sql`UPDATE summary_rewrite_maintenance SET claimed_at = NULL,
              retry_after = NULL WHERE scope_key = ${work.key} AND claimed_at = ${work.claimToken}`;
            return "deferred" as const;
          }
          yield* store.commit({
            scope,
            expectedEpoch: work.epoch,
            expectedPreviousRevisionId:
              work.headId === null ? null : SummaryRevisionId.makeUnsafe(work.headId),
            text: generated.text,
            sources: generated.sources,
            candidateIds: consumedCandidateIds,
            citedCandidateIds: generated.citedCandidateIds ?? consumedCandidateIds,
            processedThrough,
            generation: {
              provider: selection.provider,
              providerInstanceId: selection.instanceId ?? selection.provider,
              model: selection.model ?? "unknown",
            },
          });
          // Check after committing: candidates can arrive while the provider is
          // generating, so the pre-generation count is not authoritative.
          const pendingCountRows = yield* sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM summary_candidates
          WHERE scope_key = ${work.key} AND epoch = ${work.epoch} AND state = 'pending'`;
          const hasRemainingPending = (pendingCountRows[0]?.count ?? 0) > 0;
          const cadenceCursor = Math.max(work.cursor, work.through);
          yield* sql`UPDATE summary_revisions SET record_json = json_set(
            record_json, '$.continuationPending', json(${hasRemainingPending ? "true" : "false"}))
            WHERE revision_id = (SELECT head_revision_id FROM summary_scopes WHERE scope_key = ${work.key})`;
          yield* sql`UPDATE summary_rewrite_maintenance SET completed_turn_cursor = ${cadenceCursor}, claimed_at = NULL,
          retry_after = NULL, last_error = NULL
          WHERE scope_key = ${work.key} AND claimed_at = ${work.claimToken}`;
          return { committed: true, partial: hasRemainingPending };
        }),
      );
      claimedWork = null;
      return didCommit === false
        ? ("skipped" as const)
        : didCommit === "deferred"
          ? ("deferred" as const)
          : didCommit.partial
            ? ("partial" as const)
            : ("committed" as const);
    }).pipe(
      Effect.onInterrupt(() => {
        const work = claimedWork;
        claimedWork = null;
        return work
          ? Effect.uninterruptible(release(work, "Summary rewrite interrupted", false))
          : Effect.void;
      }),
      Effect.catchCause((cause) => {
        const work = claimedWork;
        claimedWork = null;
        if (work) {
          return release(work, Cause.squash(cause)).pipe(
            Effect.andThen(
              Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(Cause.squash(cause)),
            ),
          );
        }
        return Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.fail(Cause.squash(cause));
      }),
    );

  const drain = lock.withPermit(
    Effect.gen(function* () {
      while (true) {
        const result = yield* drainOne();
        if (result === false || result === "deferred") break;
        yield* Effect.yieldNow;
      }
    }),
  );
  const start = Effect.forkScoped(
    Effect.forever(
      drain.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Summary rewrite deferred; durable work remains pending."),
        ),
        Effect.andThen(Effect.sleep("1 second")),
      ),
    ),
  ).pipe(Effect.asVoid);
  const refresh = (scope: InformationScope) =>
    lock
      .withPermit(
        Effect.gen(function* () {
          const result = yield* drainOne(scope, true);
          return result === "committed"
            ? ("refreshed" as const)
            : result === "partial" || result === "skipped" || result === "deferred"
              ? ("fallback" as const)
              : ("unchanged" as const);
        }).pipe(Effect.catch(() => Effect.succeed("fallback" as const))),
      )
      .pipe(
        Effect.timeoutOption("20 seconds"),
        Effect.map(Option.getOrElse(() => "fallback" as const)),
      );
  return { start, drain, refresh };
});

export const SummaryRewriteMaintenanceLive = Layer.effect(SummaryRewriteMaintenance, make);
