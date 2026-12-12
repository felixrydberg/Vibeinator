/**
 * Opt-in live Codex qualification. This starts the production app-server
 * manager against a disposable workspace; it never copies or edits Codex auth.
 *
 * Run from apps/server with CODEX_BINARY_PATH set:
 *   VIBEINATOR_LIVE_CODEX=1 VIBEINATOR_LIVE_APPROVAL=cancel bun run integration/liveCodexQualification.ts
 *
 * VIBEINATOR_LIVE_APPROVAL accepts `cancel` (deny) or `accept` (approve).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { ApprovalRequestId, ThreadId } from "@synara/contracts";
import { CodexAppServerManager } from "../src/codexAppServerManager.ts";
import { readCodexSharedContinuationGeneration } from "../src/codexProcessEnv.ts";
import { AGENT_GATEWAY_NO_CAPABILITIES } from "../src/agentGateway/sessionLease.ts";

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const nativeThreadIdFromCursor = (cursor: unknown): string | undefined => {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
  const threadId = (cursor as { threadId?: unknown }).threadId;
  return typeof threadId === "string" && threadId.length > 0 ? threadId : undefined;
};
if (process.env.VIBEINATOR_LIVE_CODEX !== "1") {
  console.log("Live Codex qualification skipped; set VIBEINATOR_LIVE_CODEX=1 to opt in.");
  process.exit(0);
}
if (!process.env.CODEX_BINARY_PATH) throw new Error("CODEX_BINARY_PATH is required.");

const approvalDecision = process.env.VIBEINATOR_LIVE_APPROVAL === "accept" ? "accept" : "cancel";
const workspaceDir = mkdtempSync(join(tmpdir(), "vibe-live-codex-"));
const disposableHome = mkdtempSync(join(tmpdir(), "vibe-live-codex-home-"));
const previousVibeinatorHome = process.env.VIBEINATOR_HOME;
process.env.VIBEINATOR_HOME = disposableHome;
const assertDisposableTarget = (target: string, prefix: string): void => {
  const resolvedTarget = resolve(target);
  const tempRoot = resolve(tmpdir()) + sep;
  if (!resolvedTarget.startsWith(tempRoot) || !basename(resolvedTarget).startsWith(prefix)) {
    throw new Error(`Refusing cleanup outside disposable target: ${resolvedTarget}`);
  }
};
assertDisposableTarget(workspaceDir, "vibe-live-codex-");
assertDisposableTarget(disposableHome, "vibe-live-codex-home-");
const manager = new CodexAppServerManager();
const events: Array<Record<string, unknown>> = [];
const commandDiagnostics: Array<Record<string, unknown>> = [];
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const classifyNativeMessage = (value: unknown): ReadonlyArray<string> => {
  if (typeof value !== "string") return [];
  const message = value.toLowerCase();
  const patterns: ReadonlyArray<readonly [string, RegExp]> = [
    ["sandbox-setup", /sandbox|windows.?sandbox/],
    ["helper-related-message", /not found|missing|runner|helper/],
    ["permission", /permission|access denied|unauthorized/],
    ["shell", /shell|command/],
  ];
  return patterns.filter(([, pattern]) => pattern.test(message)).map(([label]) => label);
};
manager.on("event", (event) => {
  const payload = asRecord(event.payload);
  const item = asRecord(payload?.item) ?? payload;
  const itemType = typeof item?.type === "string" ? item.type : undefined;
  if (itemType?.toLowerCase().includes("command")) {
    const executable = typeof item?.executable === "string" ? item.executable : undefined;
    const cwd = typeof item?.cwd === "string" ? item.cwd : undefined;
    commandDiagnostics.push({
      method: event.method,
      itemType,
      status: item?.status,
      exitCode: item?.exitCode,
      executable: executable ? basename(executable) : undefined,
      cwd: cwd ? basename(cwd) : undefined,
      errorClasses: classifyNativeMessage(item?.error ?? item?.errorMessage),
      outputClasses: classifyNativeMessage(item?.aggregatedOutput ?? item?.output ?? item?.result),
    });
  }
  if (
    event.kind === "request" ||
    event.method === "turn/completed" ||
    event.method === "turn/aborted" ||
    event.textDelta !== undefined
  ) {
    const requestCommand =
      event.kind === "request" && typeof payload?.command === "string"
        ? payload.command
        : undefined;
    const requestCwd =
      event.kind === "request" && typeof payload?.cwd === "string" ? payload.cwd : undefined;
    const requestExecutable =
      event.kind === "request" && typeof payload?.executable === "string"
        ? payload.executable
        : undefined;
    events.push({
      kind: event.kind,
      threadId: event.threadId,
      method: event.method,
      requestId: event.requestId,
      requestKind: event.requestKind,
      turnId: event.turnId,
      textDelta: event.textDelta,
      payload: event.payload,
      ...(event.kind === "request"
        ? {
            approvalSafe:
              event.requestKind === "command" &&
              requestCwd === workspaceDir &&
              requestCommand === 'cmd /c "echo LIVE_QUALIFIED>live-qualification.txt"',
            approvalCwd: requestCwd ? basename(requestCwd) : undefined,
            approvalExecutable: requestExecutable ? basename(requestExecutable) : undefined,
          }
        : {}),
    });
  }
});

async function waitForCompleted(
  threadId: ThreadId,
  turnId: string,
  expected: string,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const completion = events.find(
      (event) =>
        event.threadId === threadId && event.method === "turn/completed" && event.turnId === turnId,
    );
    if (completion) {
      const payload = asRecord(completion.payload);
      const turn = asRecord(payload?.turn);
      if (turn?.status !== "completed")
        throw new Error(`Codex turn completed with unexpected status: ${String(turn?.status)}`);
      const streamed = events
        .filter((event) => event.threadId === threadId && event.turnId === turnId)
        .map((event) => (typeof event.textDelta === "string" ? event.textDelta : ""))
        .join("");
      if (!streamed.includes(expected))
        throw new Error(`Codex streamed content did not include expected marker ${expected}.`);
      return;
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for completed turn on ${threadId}.`);
}

async function waitForSessionCursor(threadId: ThreadId) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const session = manager.listSessions().find((candidate) => candidate.threadId === threadId);
    if (session?.resumeCursor !== undefined) return session;
    await sleep(250);
  }
  throw new Error("Timed out waiting for the production session continuation cursor.");
}

try {
  const threadId = ThreadId.makeUnsafe(`live-${randomUUID()}`);
  const started = await manager.startSession({
    threadId,
    provider: "codex",
    cwd: workspaceDir,
    runtimeMode: "approval-required",
    agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
    providerOptions: { codex: { binaryPath: process.env.CODEX_BINARY_PATH } },
  });
  const initialTurn = await manager.sendTurn({ threadId, input: "Reply with exactly LIVE_OK." });
  await waitForCompleted(threadId, initialTurn.turnId, "LIVE_OK");

  const current = await waitForSessionCursor(threadId);
  const generation = readCodexSharedContinuationGeneration({
    env: { VIBEINATOR_HOME: process.env.VIBEINATOR_HOME },
  });
  if (current?.resumeCursor === undefined || generation === undefined) {
    throw new Error("Live resume requires both a returned cursor and verified generation.");
  }
  const originalNativeThreadId = nativeThreadIdFromCursor(current.resumeCursor);
  if (!originalNativeThreadId) {
    const cursorShape =
      current.resumeCursor && typeof current.resumeCursor === "object"
        ? Object.keys(current.resumeCursor as Record<string, unknown>)
        : typeof current.resumeCursor;
    throw new Error(
      `Live session returned no native thread identity (${typeof cursorShape === "string" ? cursorShape : "object"}).`,
    );
  }
  await manager.stopSession(threadId);
  await manager.startSession({
    threadId,
    provider: "codex",
    cwd: workspaceDir,
    runtimeMode: "approval-required",
    resumeCursor: current.resumeCursor,
    expectedCodexContinuationGeneration: generation,
    agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
    providerOptions: { codex: { binaryPath: process.env.CODEX_BINARY_PATH } },
  });
  const resumedSession = manager.listSessions().find((session) => session.threadId === threadId);
  const resumedNativeThreadId = nativeThreadIdFromCursor(resumedSession?.resumeCursor);
  if (resumedNativeThreadId !== originalNativeThreadId) {
    throw new Error("Live resume changed the native thread identity.");
  }
  const resumedTurn = await manager.sendTurn({
    threadId,
    input: "Reply with exactly LIVE_RESUMED.",
  });
  await waitForCompleted(threadId, resumedTurn.turnId, "LIVE_RESUMED");

  const interruptedTurn = await manager.sendTurn({
    threadId,
    input: "Write a long answer beginning with INTERRUPT_ME and continue for several paragraphs.",
  });
  await sleep(500);
  await manager.interruptTurn(threadId);
  const interruptDeadline = Date.now() + 30_000;
  const isInterruptedTerminal = (event: Record<string, unknown>): boolean => {
    if (event.threadId !== threadId || event.turnId !== interruptedTurn.turnId) return false;
    const payload = asRecord(event.payload);
    const abandonedBy = typeof payload?.abandonedBy === "string" ? payload.abandonedBy : "";
    const synthetic = abandonedBy === "provider-already-idle" || abandonedBy === "turnIdleWatchdog";
    if (synthetic) return false;
    if (event.method === "turn/aborted") return true;
    if (event.method !== "turn/completed") return false;
    const turn = asRecord(asRecord(event.payload)?.turn);
    return turn?.status === "interrupted";
  };
  while (Date.now() < interruptDeadline && !events.some(isInterruptedTerminal)) await sleep(250);
  if (!events.some(isInterruptedTerminal))
    throw new Error("Codex interruption was not independently confirmed by turn/aborted.");

  const approvalThreadId = ThreadId.makeUnsafe(`live-approval-${randomUUID()}`);
  await manager.startSession({
    threadId: approvalThreadId,
    provider: "codex",
    cwd: workspaceDir,
    runtimeMode: "approval-required",
    agentGatewayCapabilityInput: AGENT_GATEWAY_NO_CAPABILITIES,
    providerOptions: { codex: { binaryPath: process.env.CODEX_BINARY_PATH } },
  });
  const qualificationFile = join(workspaceDir, "live-qualification.txt");
  await manager.sendTurn({
    threadId: approvalThreadId,
    input:
      'Run exactly this command from the workspace root: cmd /c "echo LIVE_QUALIFIED>live-qualification.txt". Do not do anything else until the command succeeds, then report the result.',
  });
  const deadline = Date.now() + 30_000;
  let approvalRequest: Record<string, unknown> | undefined;
  while (Date.now() < deadline && !approvalRequest) {
    approvalRequest = events.find(
      (event) =>
        event.kind === "request" &&
        event.threadId === approvalThreadId &&
        typeof event.requestId === "string",
    );
    if (!approvalRequest) await sleep(250);
  }
  if (!approvalRequest) throw new Error("Timed out waiting for a typed approval request.");
  if (approvalRequest.approvalSafe !== true) {
    await manager.respondToRequest(
      approvalThreadId,
      ApprovalRequestId.makeUnsafe(approvalRequest.requestId as string),
      "cancel",
    );
    throw new Error("Refusing unexpected approval command.");
  }
  await manager.respondToRequest(
    approvalThreadId,
    ApprovalRequestId.makeUnsafe(approvalRequest.requestId as string),
    approvalDecision,
  );
  const handledRequestIds = new Set([approvalRequest.requestId as string]);
  const settlementDeadline = Date.now() + 30_000;
  while (Date.now() < settlementDeadline) {
    const nextRequest = events.find(
      (event) =>
        event.kind === "request" &&
        event.threadId === approvalThreadId &&
        typeof event.requestId === "string" &&
        !handledRequestIds.has(event.requestId),
    );
    if (nextRequest) {
      const requestId = nextRequest.requestId as string;
      handledRequestIds.add(requestId);
      if (nextRequest.approvalSafe !== true) {
        await manager.respondToRequest(
          approvalThreadId,
          ApprovalRequestId.makeUnsafe(requestId),
          "cancel",
        );
        throw new Error("Refusing unexpected follow-up approval request.");
      }
      await manager.respondToRequest(
        approvalThreadId,
        ApprovalRequestId.makeUnsafe(requestId),
        approvalDecision,
      );
      if (approvalDecision === "cancel") break;
    }
    if (
      approvalDecision === "accept" &&
      existsSync(qualificationFile) &&
      readFileSync(qualificationFile, "utf8").trimEnd() === "LIVE_QUALIFIED"
    ) {
      break;
    }
    await sleep(250);
  }
  if (approvalDecision === "accept") {
    if (
      !existsSync(qualificationFile) ||
      readFileSync(qualificationFile, "utf8").trimEnd() !== "LIVE_QUALIFIED"
    ) {
      throw new Error(
        "Approved disposable file operation did not produce the exact expected file.",
      );
    }
    await manager.interruptTurn(approvalThreadId);
  } else if (existsSync(qualificationFile)) {
    throw new Error("Denied disposable file operation produced a file.");
  }

  console.log(
    JSON.stringify({
      threadStarted: Boolean(started.threadId),
      streamedTurnCompleted: true,
      continuationGenerationPresent: generation !== undefined,
      resumed: true,
      approvalRequestKind: approvalRequest.requestKind,
      approvalDecision,
      commandDiagnostics,
      turnCompletions: events
        .filter((event) => event.method === "turn/completed")
        .map((event) => ({
          threadId: event.threadId,
          turnId: event.turnId,
          method: event.method,
          status: asRecord(asRecord(event.payload)?.turn)?.status,
        })),
    }),
  );
} finally {
  let sessionsRemaining = manager.listSessions().length;
  try {
    await manager.stopAll();
  } finally {
    sessionsRemaining = manager.listSessions().length;
    try {
      rmSync(workspaceDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } finally {
      try {
        rmSync(disposableHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
      } finally {
        if (previousVibeinatorHome === undefined) delete process.env.VIBEINATOR_HOME;
        else process.env.VIBEINATOR_HOME = previousVibeinatorHome;
      }
    }
  }
  console.log(
    JSON.stringify({
      teardownSessionsRemaining: sessionsRemaining,
      disposableWorkspaceRemoved: !existsSync(workspaceDir),
    }),
  );
}
