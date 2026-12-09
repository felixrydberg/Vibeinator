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
      text: "Continue from the exact latest request.",
    },
  ],
  earlierMessageCount: 0,
  currentRequest: "Continue from the exact latest request.",
  maxInputChars: 120_000,
  reservedChars: 2_000,
  unsummarizedSources: 1,
});
const manager = new CodexAppServerManager();
manager.on("event", (event) => {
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
  const adapter = yield* ClaudeAdapter;
  const codex = yield* Effect.promise(() =>
    manager.startSession({
      threadId,
      provider: "codex",
      cwd: workspace,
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
  yield* Effect.promise(() => manager.sendTurn({ threadId, input: dispatchText }));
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
  yield* adapter.sendTurn({ threadId, input: dispatchText, attachments: [] });
  const claudeDeadline = Date.now() + 90_000;
  yield* Effect.promise(async () => {
    while (
      Date.now() < claudeDeadline &&
      (await Effect.runPromise(adapter.readThread(threadId))).turns.at(-1)?.status !== "completed"
    )
      await new Promise((resolve) => setTimeout(resolve, 250));
  });
  if ((yield* adapter.readThread(threadId)).turns.at(-1)?.status !== "completed")
    throw new Error("Claude handoff turn did not complete within 90 seconds.");
  const stored = yield* handoffStore.get(
    { projectId: ProjectId.makeUnsafe("live-handoff-project"), threadId },
    packetId,
  );
  if (!stored || stored.prepared.dispatchText !== packet.dispatchText)
    throw new Error("Durable handoff packet did not preserve exact dispatch text.");
  yield* adapter.stopSession(threadId);
  console.log(
    JSON.stringify(
      {
        codexStarted: Boolean(codex.threadId),
        codexSourceTurnCompleted: true,
        claudeStarted: Boolean(claudeSession.threadId),
        claudeHandoffTurnCompleted: true,
        exactLatestRequestIncluded: dispatchText.includes(
          "Continue from the exact latest request.",
        ),
        packetChars: dispatchText.length,
        durablePacketStored: true,
        recoveryCursorPresent: Boolean(claudeSession.resumeCursor),
      },
      null,
      2,
    ),
  );
}).pipe(
  Effect.provide(HandoffStoreLive),
  Effect.provide(makeClaudeAdapterLive()),
  Effect.provide(ServerConfig.layerTest(workspace, home)),
  Effect.provide(migrationLayer),
  Effect.provide(sqliteLayer),
  Effect.provide(NodeServices.layer),
);
try {
  await Effect.runPromise(program);
} finally {
  await manager.stopAll().catch(() => undefined);
  rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  if (priorHome === undefined) delete process.env.VIBEINATOR_HOME;
  else process.env.VIBEINATOR_HOME = priorHome;
  console.log(
    JSON.stringify({
      disposableWorkspaceRemoved: !existsSync(workspace),
      disposableHomeRemoved: !existsSync(home),
    }),
  );
}
