/** Opt-in narrow native-provider transfer proof; not durable full-handoff qualification. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, basename, sep } from "node:path";
import { ApprovalRequestId, MessageId, ProjectId, ThreadId } from "@synara/contracts";
import { buildHandoffPacket } from "../src/orchestration/handoffPacket.ts";
import { CodexAppServerManager } from "../src/codexAppServerManager.ts";
import { AGENT_GATEWAY_NO_CAPABILITIES } from "../src/agentGateway/sessionLease.ts";
import { ClaudeAdapter } from "../src/provider/Services/ClaudeAdapter.ts";
import { makeClaudeAdapterLive } from "../src/provider/Layers/ClaudeAdapter.ts";
import { ServerConfig } from "../src/config.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as NodeSqliteClient from "../src/persistence/NodeSqliteClient.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import { HandoffStore } from "../src/persistence/Services/HandoffStore.ts";
import { HandoffStoreLive } from "../src/persistence/Layers/HandoffStore.ts";
import { NativeArchiveRepository } from "../src/persistence/Services/NativeArchive.ts";
import { NativeArchiveRepositoryLive } from "../src/persistence/Layers/NativeArchive.ts";
import { Stream } from "effect";
import { hasAssistantTextMarker, matchesArchivedModel } from "./qualificationGuards.ts";

if (process.env.VIBEINATOR_LIVE_HANDOFF !== "1") {
  console.log("Live handoff qualification skipped; set VIBEINATOR_LIVE_HANDOFF=1 to opt in.");
  process.exit(0);
}
if (!process.env.CODEX_BINARY_PATH) throw new Error("CODEX_BINARY_PATH is required.");
if (!process.env.VIBEINATOR_LIVE_CODEX_MODEL)
  throw new Error("VIBEINATOR_LIVE_CODEX_MODEL is required.");
const codexModel = process.env.VIBEINATOR_LIVE_CODEX_MODEL;
const workspace = mkdtempSync(join(tmpdir(), "vibe-live-handoff-"));
const home = mkdtempSync(join(tmpdir(), "vibe-live-handoff-home-"));
const priorHome = process.env.VIBEINATOR_HOME;
process.env.VIBEINATOR_HOME = home;
const assertDisposable = (target: string, prefix: string) => {
  const resolved = resolve(target);
  if (!(resolved.startsWith(resolve(tmpdir()) + sep) && basename(resolved).startsWith(prefix)))
    throw new Error(`Refusing cleanup outside disposable target: ${resolved}`);
};
assertDisposable(workspace, "vibe-live-handoff-");
assertDisposable(home, "vibe-live-handoff-home-");
const threadId = ThreadId.makeUnsafe(`handoff-${randomUUID()}`);
const cancelRequestBounded = async (requestId: string): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      await manager.respondToRequest(threadId, ApprovalRequestId.makeUnsafe(requestId), "cancel");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
};
const packet = buildHandoffPacket({
  projectId: ProjectId.makeUnsafe("live-handoff-project"),
  threadId,
  sourceWatermark: { orchestrationSequence: 1, captureSequence: 0 },
  projectSummary: { revision: null, refresh: "unavailable" },
  chatSummary: { revision: null, refresh: "unavailable" },
  objective: null,
  recentMessages: [
    {
      threadId,
      messageId: MessageId.makeUnsafe("latest-message"),
      role: "user",
      text: "Reply exactly HANDOFF_LIVE_OK. Do not use tools or change files.",
    },
  ],
  earlierMessageCount: 0,
  currentRequest: "Reply exactly HANDOFF_LIVE_OK. Do not use tools or change files.",
  maxInputChars: 120_000,
  reservedChars: 2_000,
  unsummarizedSources: 1,
});
const manager = new CodexAppServerManager();
const codexEvents: Array<Record<string, unknown>> = [];
manager.on("event", (event) => {
  if (
    event.threadId === threadId &&
    (event.method === "turn/completed" || event.textDelta !== undefined)
  )
    codexEvents.push(event as unknown as Record<string, unknown>);
  if (
    event.kind === "request" &&
    event.threadId === threadId &&
    typeof event.requestId === "string"
  )
    void cancelRequestBounded(event.requestId);
});
const sqliteFilename = join(home, "handoff.sqlite");
const sqliteLayer = NodeSqliteClient.layer({ filename: sqliteFilename });
const migrationLayer = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(sqliteLayer));
const program = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient.SqlClient;
  const now = new Date().toISOString();
  yield* sql`INSERT INTO projection_projects(project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('live-handoff-project','Live handoff',${workspace},'[]',${now},${now})`;
  yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,created_at,updated_at) VALUES (${threadId},'live-handoff-project','Live handoff',${now},${now})`;
  yield* sql`INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,stream_version,event_type,occurred_at,command_id,actor_kind,payload_json,metadata_json) VALUES ('live-handoff-event','thread',${threadId},1,'thread.turn-start-requested',${now},'live-handoff-command','user','{}','{}')`;
  const handoffStore = yield* HandoffStore;
  const archive = yield* NativeArchiveRepository;
  const adapter = yield* ClaudeAdapter;
  const claudeEvents: Array<any> = [];
  yield* Effect.forkScoped(
    Stream.runForEach(adapter.streamEvents, (event) =>
      Effect.sync(() => {
        if (event.threadId === threadId) claudeEvents.push(event);
      }),
    ),
  );
  const codex = yield* Effect.promise(() =>
    manager.startSession({
      threadId,
      provider: "codex",
      cwd: workspace,
      model: codexModel,
      runtimeMode: "approval-required",
      agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
      providerOptions: { codex: { binaryPath: process.env.CODEX_BINARY_PATH! } },
    }),
  );
  const dispatchText = packet.dispatchText ?? "";
  const packetId = yield* handoffStore.prepare({
    prepared: packet,
    eventSequence: 1,
    reason: "handoff",
    provider: "codex",
    providerInstanceId: "codex",
    lifecycleGeneration: "live-handoff",
    dispatchInput: {
      threadId,
      input: dispatchText,
      modelSelection: { provider: "codex", model: codexModel },
    },
  });
  const stored = yield* handoffStore.get(
    { projectId: ProjectId.makeUnsafe("live-handoff-project"), threadId },
    packetId,
  );
  if (!stored) throw new Error("Durable handoff packet was not readable before dispatch.");
  const dispatchChunks = yield* Stream.runCollect(
    archive.streamPayload({
      projectId: ProjectId.makeUnsafe("live-handoff-project"),
      threadId,
      payloadId: stored.packet.dispatchInput.payloadId,
    }),
  );
  const dispatchBytes = new Uint8Array(
    dispatchChunks.reduce((total, chunk) => total + chunk.length, 0),
  );
  let dispatchOffset = 0;
  for (const chunk of dispatchChunks) {
    dispatchBytes.set(chunk, dispatchOffset);
    dispatchOffset += chunk.length;
  }
  const storedDispatchInput = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(dispatchBytes),
  ) as {
    input?: unknown;
    modelSelection?: { model?: unknown };
  };
  if (typeof storedDispatchInput.input !== "string" || storedDispatchInput.input !== dispatchText)
    throw new Error("Durable handoff packet did not preserve exact dispatch input.");
  const storedDispatchText = storedDispatchInput.input;
  if (storedDispatchInput.modelSelection?.model !== codexModel)
    throw new Error("Durable handoff packet did not preserve the selected Codex model.");
  const codexTurn = yield* Effect.promise(() =>
    manager.sendTurn({
      threadId,
      input: storedDispatchText,
      model: storedDispatchInput.modelSelection?.model as string,
    }),
  );
  const effectiveCodexModel = manager
    .listSessions()
    .find((item) => item.threadId === threadId)?.model;
  if (!matchesArchivedModel(effectiveCodexModel, storedDispatchInput.modelSelection?.model)) {
    throw new Error(
      `Codex post-dispatch model differed from archived selection (${String(effectiveCodexModel)} !== ${String(storedDispatchInput.modelSelection?.model)}).`,
    );
  }
  const deadline = Date.now() + 90_000;
  yield* Effect.promise(async () => {
    while (
      Date.now() < deadline &&
      (await manager.readThread(threadId)).turns.at(-1)?.status !== "completed"
    )
      await new Promise((resolve) => setTimeout(resolve, 250));
  });
  if (
    (yield* Effect.promise(() => manager.readThread(threadId))).turns.at(-1)?.status !== "completed"
  )
    throw new Error("Codex handoff source turn did not complete within 90 seconds.");
  const codexCompletion = codexEvents.find(
    (event) => event.method === "turn/completed" && event.turnId === codexTurn.turnId,
  );
  if (!codexCompletion)
    throw new Error("Codex source turn lacks a correlated turn/completed event.");
  const codexStream = codexEvents
    .filter((event) => event.turnId === codexTurn.turnId)
    .map((event) => (typeof event.textDelta === "string" ? event.textDelta : ""))
    .join("");
  if (!codexStream.includes("HANDOFF_LIVE_OK"))
    throw new Error("Codex handoff output did not include expected marker HANDOFF_LIVE_OK.");
  yield* Effect.promise(() => manager.stopSession(threadId));
  const claudeSession = yield* adapter.startSession({
    threadId,
    provider: "claudeAgent",
    cwd: workspace,
    runtimeMode: "approval-required",
    modelSelection: {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-sonnet-5",
    },
  });
  const claudeTurn = yield* adapter.sendTurn({
    threadId,
    input: storedDispatchText,
    attachments: [],
  });
  const claudeDeadline = Date.now() + 90_000;
  yield* Effect.promise(async () => {
    while (
      Date.now() < claudeDeadline &&
      !claudeEvents.some(
        (event) =>
          event.type === "turn.completed" &&
          event.threadId === threadId &&
          event.turnId === claudeTurn.turnId &&
          event.payload?.state === "completed",
      )
    )
      await new Promise((resolve) => setTimeout(resolve, 250));
  });
  if (
    !claudeEvents.some(
      (event) =>
        event.type === "turn.completed" &&
        event.threadId === threadId &&
        event.turnId === claudeTurn.turnId &&
        event.payload?.state === "completed",
    )
  )
    throw new Error("Claude handoff turn did not complete within 90 seconds.");
  const claudeCompletion = claudeEvents.find(
    (event) =>
      event.type === "turn.completed" &&
      event.threadId === threadId &&
      event.turnId === claudeTurn.turnId,
  );
  if (!claudeCompletion) throw new Error("Claude handoff lacks a correlated turn.completed event.");
  if (claudeCompletion.payload?.state !== "completed")
    throw new Error(
      `Claude handoff event has unexpected state: ${String(claudeCompletion.payload?.state)}`,
    );
  if (
    !hasAssistantTextMarker(claudeEvents, {
      threadId,
      turnId: claudeTurn.turnId,
      marker: "HANDOFF_LIVE_OK",
    })
  )
    throw new Error("Claude handoff output did not include expected marker HANDOFF_LIVE_OK.");
  if (stored.prepared.dispatchText !== packet.dispatchText)
    throw new Error("Durable handoff packet did not preserve exact dispatch text.");
  yield* adapter.stopSession(threadId);
  console.log(
    JSON.stringify(
      {
        codexStarted: Boolean(codex.threadId),
        codexSourceTurnCompleted: true,
        codexEffectiveModel: effectiveCodexModel,
        claudeStarted: Boolean(claudeSession.threadId),
        claudeHandoffTurnCompleted: true,
        exactLatestRequestIncluded: storedDispatchText.includes(
          "Reply exactly HANDOFF_LIVE_OK. Do not use tools or change files.",
        ),
        packetChars: storedDispatchText.length,
        durablePacketStored: true,
        recoveryCursorPresent: Boolean(claudeSession.resumeCursor),
      },
      null,
      2,
    ),
  );
}).pipe(
  Effect.provide(HandoffStoreLive),
  Effect.provide(NativeArchiveRepositoryLive),
  Effect.provide(makeClaudeAdapterLive()),
  Effect.provide(ServerConfig.layerTest(workspace, home)),
  Effect.provide(migrationLayer),
  Effect.provide(sqliteLayer),
  Effect.provide(NodeServices.layer),
  Effect.scoped,
);
try {
  await Effect.runPromise(program);
} finally {
  try {
    await manager.stopAll().catch(() => undefined);
  } finally {
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 60, retryDelay: 500 });
    } finally {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 60, retryDelay: 500 });
      } finally {
        if (priorHome === undefined) delete process.env.VIBEINATOR_HOME;
        else process.env.VIBEINATOR_HOME = priorHome;
      }
    }
  }
  console.log(
    JSON.stringify({
      disposableWorkspaceRemoved: !existsSync(workspace),
      disposableHomeRemoved: !existsSync(home),
    }),
  );
}
