/** Opt-in live Claude adapter qualification. Requires VIBEINATOR_LIVE_CLAUDE=1. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { ApprovalRequestId, ThreadId } from "@synara/contracts";
import { Effect, Fiber, Layer, Stream } from "effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerConfig } from "../src/config.ts";
import { ClaudeAdapter } from "../src/provider/Services/ClaudeAdapter.ts";
import { makeClaudeAdapterLive } from "../src/provider/Layers/ClaudeAdapter.ts";

if (process.env.VIBEINATOR_LIVE_CLAUDE !== "1") {
  console.log("Live Claude qualification skipped; set VIBEINATOR_LIVE_CLAUDE=1 to opt in.");
  process.exit(0);
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const workspace = mkdtempSync(join(tmpdir(), "vibe-live-claude-"));
const home = mkdtempSync(join(tmpdir(), "vibe-live-claude-home-"));
const priorHome = process.env.VIBEINATOR_HOME;
process.env.VIBEINATOR_HOME = home;
const assertDisposable = (target: string, prefix: string) => {
  const resolved = resolve(target);
  const root = resolve(tmpdir()) + sep;
  if (!resolved.startsWith(root) || !basename(resolved).startsWith(prefix))
    throw new Error(`Refusing cleanup outside disposable target: ${resolved}`);
};
assertDisposable(workspace, "vibe-live-claude-");
assertDisposable(home, "vibe-live-claude-home-");
const threadId = ThreadId.makeUnsafe(`live-claude-${randomUUID()}`);
const file = join(workspace, "live-claude-qualification.txt");
const program = Effect.scoped(
  Effect.gen(function* () {
    const adapter = yield* ClaudeAdapter;
    const events: Array<any> = [];
    yield* Effect.forkScoped(
      Stream.runForEach(adapter.streamEvents, (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
      ),
    );
    const session = yield* adapter.startSession({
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
    const initialTurn = yield* adapter.sendTurn({
      threadId,
      input: "Reply with exactly LIVE_CLAUDE_OK.",
      attachments: [],
    });
    const waitTurn = async (turnId: string, expectedText?: string) => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const terminal = events.find(
          (event) =>
            event.threadId === threadId &&
            event.turnId === turnId &&
            event.type === "turn.completed" &&
            event.payload?.state === "completed",
        );
        if (terminal) {
          const streamed = events
            .filter(
              (event) =>
                event.threadId === threadId &&
                event.turnId === terminal?.turnId &&
                event.type === "content.delta" &&
                event.payload?.streamKind === "assistant_text",
            )
            .map((event) => event.payload?.delta ?? "")
            .join("");
          if (expectedText !== undefined && !streamed.includes(expectedText))
            throw new Error(
              `Claude streamed content did not include expected marker ${expectedText}.`,
            );
          return terminal;
        }
        await sleep(250);
      }
      throw new Error("Timed out waiting for Claude turn completion.");
    };
    yield* Effect.promise(() => waitTurn(initialTurn.turnId, "LIVE_CLAUDE_OK"));
    const operation =
      "Use the shell to create live-claude-qualification.txt containing exactly LIVE_CLAUDE_QUALIFIED, then report the result.";
    const deniedTurn = yield* adapter.sendTurn({ threadId, input: operation, attachments: [] });
    const handledRequestIds = new Set<string>();
    const waitRequest = async () => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const request = events.findLast(
          (event) =>
            event.type === "request.opened" &&
            event.requestId &&
            !handledRequestIds.has(event.requestId) &&
            (event.payload?.requestType === "file_change_approval" ||
              event.payload?.requestType === "command_execution_approval"),
        );
        if (request) return request;
        await sleep(200);
      }
      throw new Error("Timed out waiting for Claude approval request.");
    };
    const safeTarget = (request: any) => {
      const input = request.payload?.args?.input;
      if (typeof input?.file_path === "string") return input.file_path === file;
      if (typeof input?.command === "string")
        return /^printf ['"]?%s['"]? ['"]?LIVE_CLAUDE_QUALIFIED['"]? > live-claude-qualification\.txt && cat live-claude-qualification\.txt$/u.test(
          input.command,
        );
      return false;
    };
    const denied = yield* Effect.promise(waitRequest);
    if (!safeTarget(denied)) throw new Error("Approval target escaped the disposable file.");
    yield* Effect.promise(() => sleep(25));
    yield* adapter.respondToRequest(
      threadId,
      ApprovalRequestId.makeUnsafe(denied.requestId),
      "decline",
    );
    handledRequestIds.add(denied.requestId);
    yield* Effect.promise(() => waitTurn(deniedTurn.turnId));
    if (existsSync(file)) throw new Error("Denied file operation produced a file.");
    const approvedTurn = yield* adapter.sendTurn({ threadId, input: operation, attachments: [] });
    const approved = yield* Effect.promise(waitRequest);
    if (!safeTarget(approved)) throw new Error("Approval target escaped the disposable file.");
    yield* Effect.promise(() => sleep(25));
    yield* adapter.respondToRequest(
      threadId,
      ApprovalRequestId.makeUnsafe(approved.requestId),
      "accept",
    );
    handledRequestIds.add(approved.requestId);
    yield* Effect.promise(() => waitTurn(approvedTurn.turnId));
    if (!existsSync(file) || readFileSync(file, "utf8").trimEnd() !== "LIVE_CLAUDE_QUALIFIED")
      throw new Error("Approved file operation did not produce the expected file.");
    const interruptedTurn = yield* adapter.sendTurn({
      threadId,
      input: "Write a long answer beginning with INTERRUPT_ME and continue for several paragraphs.",
      attachments: [],
    });
    yield* Effect.promise(() => sleep(500));
    yield* adapter.interruptTurn(threadId);
    const interruptedDeadline = Date.now() + 30_000;
    while (
      Date.now() < interruptedDeadline &&
      !events.some(
        (event) =>
          event.threadId === threadId &&
          event.turnId === interruptedTurn.turnId &&
          event.type === "turn.completed" &&
          event.payload?.state === "interrupted",
      )
    )
      yield* Effect.promise(() => sleep(250));
    if (
      !events.some(
        (event) =>
          event.threadId === threadId &&
          event.turnId === interruptedTurn.turnId &&
          event.type === "turn.completed" &&
          event.payload?.state === "interrupted",
      )
    )
      throw new Error(
        "Claude interruption was not independently confirmed by an interrupted terminal event.",
      );
    const before = (yield* adapter.listSessions()).find((item) => item.threadId === threadId);
    if (!before?.resumeCursor)
      throw new Error("Interrupted session returned no continuation cursor.");
    yield* adapter.stopSession(threadId);
    const resumed = yield* adapter.startSession({
      threadId,
      provider: "claudeAgent",
      cwd: workspace,
      runtimeMode: "approval-required",
      resumeCursor: before.resumeCursor,
      modelSelection: {
        provider: "claudeAgent",
        instanceId: "claudeAgent",
        model: "claude-sonnet-5",
      },
    });
    if (
      !adapter.didResumeSession?.(
        {
          threadId,
          provider: "claudeAgent",
          cwd: workspace,
          runtimeMode: "approval-required",
          resumeCursor: before.resumeCursor,
        },
        resumed,
      )
    )
      throw new Error("Claude resume did not preserve continuation identity.");
    const resumedTurn = yield* adapter.sendTurn({
      threadId,
      input: "Reply with exactly LIVE_CLAUDE_RESUMED.",
      attachments: [],
    });
    yield* Effect.promise(() => waitTurn(resumedTurn.turnId, "LIVE_CLAUDE_RESUMED"));
    console.log(
      JSON.stringify(
        {
          sessionStarted: Boolean(session.threadId),
          streamedTurnCompleted: true,
          deniedNoFile: true,
          approvedFileContent: "LIVE_CLAUDE_QUALIFIED",
          interrupted: true,
          resumed: true,
          nativeSessionIdentityPreserved: true,
        },
        null,
        2,
      ),
    );
    yield* adapter.stopSession(threadId);
  }),
).pipe(
  Effect.provide(makeClaudeAdapterLive()),
  Effect.provide(ServerConfig.layerTest(workspace, home)),
  Effect.provide(NodeServices.layer),
);
try {
  await Effect.runPromise(program);
} finally {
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
