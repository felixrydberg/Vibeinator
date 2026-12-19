import type { CommanderResult } from "../../packages/contracts/src/commander.ts";
import {
  parseDesktopWorkerRequest,
  type DesktopRequestId,
  type DesktopWorkerReply,
} from "../../packages/contracts/src/desktop.ts";
import { openCommander } from "../commander/src/dispatcher.ts";

const parentPort = process.parentPort;
const commander = openCommander({ home: process.env.VIBEINATOR_HOME });
const active = new Map<DesktopRequestId, { controller: AbortController; work: Promise<void> }>();
let closing = false;
let closeWork: Promise<void> | null = null;

function send(reply: DesktopWorkerReply): void {
  parentPort.postMessage(reply);
}

function sendFailure(requestId: DesktopRequestId, result: CommanderResult): void {
  send({ type: "result", requestId, result });
}

async function dispatch(requestId: DesktopRequestId, command: unknown): Promise<void> {
  if (closing) {
    sendFailure(requestId, {
      ok: false,
      requestId,
      error: { code: "CLOSING", message: "Commander is shutting down." },
    });
    return;
  }
  if (active.has(requestId)) {
    sendFailure(requestId, {
      ok: false,
      requestId,
      error: { code: "DUPLICATE_REQUEST", message: "Commander request ID is already active." },
    });
    return;
  }

  const controller = new AbortController();
  const work = commander
    .dispatch(command, {
      requestId,
      signal: controller.signal,
      onEvent(event) {
        send({ type: "event", requestId, event });
      },
    })
    .then(
      (result) => send({ type: "result", requestId, result }),
      () =>
        sendFailure(requestId, {
          ok: false,
          requestId,
          error: { code: "COMMAND_FAILED", message: "Commander could not complete the command." },
        }),
    )
    .finally(() => active.delete(requestId));
  active.set(requestId, { controller, work });
}

function close(): Promise<void> {
  if (closeWork) return closeWork;
  closing = true;
  for (const request of active.values())
    request.controller.abort(new Error("Commander worker is closing."));
  closeWork = (async () => {
    await Promise.allSettled([...active.values()].map((request) => request.work));
    await commander.close();
    send({ type: "closed" });
    setImmediate(() => process.exit(0));
  })();
  return closeWork;
}

parentPort.on("message", (event) => {
  let request;
  try {
    request = parseDesktopWorkerRequest(event.data);
  } catch {
    return;
  }
  switch (request.type) {
    case "dispatch":
      void dispatch(request.requestId, request.command);
      return;
    case "cancel": {
      const requestState = active.get(request.requestId);
      requestState?.controller.abort(new Error("User stopped this generation."));
      send({
        type: "cancel-accepted",
        requestId: request.requestId,
        accepted: requestState !== undefined,
      });
      return;
    }
    case "close":
      void close();
      return;
  }
});

send({ type: "ready" });
