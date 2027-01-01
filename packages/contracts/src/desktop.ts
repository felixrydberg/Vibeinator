/** Narrow request and event boundary between the Commander desktop and worker. */

import {
  parseCommanderCommand,
  type CommanderCommand,
  type CommanderEvent,
  type CommanderResult,
} from "./commander.ts";

export const desktopCommandTypes = [
  "projects.list",
  "projects.create",
  "projects.get",
  "projects.delete",
  "projects.doctor",
  "projects.inspect",
  "projects.clone",
  "projects.update",
  "projects.issues",
  "projects.repositories",
  "tasks.list",
  "tasks.create",
  "tasks.get",
  "tasks.archive",
  "tasks.delete",
  "tasks.overview",
  "tasks.diff",
  "tasks.update",
  "tasks.worktree.create",
  "tasks.worktree.status",
  "tasks.worktree.remove",
  "history.get",
  "history.search",
  "events.get",
  "summaries.get",
  "summaries.refresh",
  "handoffs.prepare",
  "recall.prepare",
  "providers.list",
  "providers.probe",
  "providers.configure",
  "providers.usage",
  "turns.start",
  "turns.continue",
  "turns.resume",
  "turns.handoff",
  "turns.stop",
  "turns.reconcile",
  "approvals.list",
  "approvals.answer",
  "workflows.plan",
  "workflows.implement",
  "workflows.verify",
  "workflows.synthesize",
  "panels.run",
  "panels.get",
  "panels.list",
  "artifacts.list",
  "decisions.get",
] as const satisfies readonly CommanderCommand["type"][];

const desktopCommandTypeSet: ReadonlySet<string> = new Set(desktopCommandTypes);
const desktopEventTypes: ReadonlySet<string> = new Set([
  "turn.prepared",
  "turn.text.delta",
  "turn.text.part",
  "turn.session",
  "turn.route",
  "turn.status",
  "turn.finished",
  "turn.stop-requested",
  "turn.activity",
  "turn.subagent",
  "turn.approval",
  "turn.result",
  "turn.usage",
  "turn.recovered",
  "turn.reconciled",
  "task.updated",
  "project.updated",
  "project.created",
  "task.created",
  "context.refresh",
]);

export type DesktopRequestId = string & { readonly __desktopRequestId: unique symbol };

export type DesktopDispatchRequest = {
  requestId: DesktopRequestId;
  command: CommanderCommand;
};

export type DesktopWorkerRequest =
  | { type: "dispatch"; requestId: DesktopRequestId; command: CommanderCommand }
  | { type: "cancel"; requestId: DesktopRequestId }
  | { type: "close" };

export type DesktopWorkerReply =
  | { type: "ready" }
  | { type: "event"; requestId: DesktopRequestId; event: CommanderEvent }
  | { type: "result"; requestId: DesktopRequestId; result: CommanderResult }
  | { type: "cancel-accepted"; requestId: DesktopRequestId; accepted: boolean }
  | { type: "closed" }
  | { type: "failed"; requestId?: DesktopRequestId; code: string; message: string };

export class DesktopProtocolError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "DesktopProtocolError";
  }
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DesktopProtocolError("Desktop message must be an object.");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new DesktopProtocolError("Desktop message must be a plain object.");
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    throw new DesktopProtocolError("Desktop message contains unsupported fields.");
  }
}

export function parseDesktopRequestId(value: unknown): DesktopRequestId {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
  ) {
    throw new DesktopProtocolError("Desktop request ID must be a UUID.");
  }
  return value as DesktopRequestId;
}

export function parseDesktopCommand(value: unknown): CommanderCommand {
  const command = parseCommanderCommand(value);
  if (!desktopCommandTypeSet.has(command.type)) {
    throw new DesktopProtocolError("Command is not available in the desktop app.");
  }
  return command;
}

export function parseDesktopDispatchRequest(value: unknown): DesktopDispatchRequest {
  const input = record(value);
  exactKeys(input, ["requestId", "command"]);
  return {
    requestId: parseDesktopRequestId(input.requestId),
    command: parseDesktopCommand(input.command),
  };
}

export function parseDesktopWorkerRequest(value: unknown): DesktopWorkerRequest {
  const input = record(value);
  if (input.type === "dispatch") {
    exactKeys(input, ["type", "requestId", "command"]);
    return {
      type: input.type,
      requestId: parseDesktopRequestId(input.requestId),
      command: parseDesktopCommand(input.command),
    };
  }
  if (input.type === "cancel") {
    exactKeys(input, ["type", "requestId"]);
    return { type: input.type, requestId: parseDesktopRequestId(input.requestId) };
  }
  if (input.type === "close") {
    exactKeys(input, ["type"]);
    return { type: input.type };
  }
  throw new DesktopProtocolError("Unknown desktop worker request.");
}

function isCommanderEvent(value: unknown, requestId: DesktopRequestId): value is CommanderEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  return (
    input.requestId === requestId &&
    typeof input.type === "string" &&
    desktopEventTypes.has(input.type)
  );
}

export function parseDesktopWorkerReply(value: unknown): DesktopWorkerReply {
  const input = record(value);
  if (input.type === "ready" || input.type === "closed") {
    exactKeys(input, ["type"]);
    return { type: input.type };
  }
  if (input.type === "event") {
    exactKeys(input, ["type", "requestId", "event"]);
    const requestId = parseDesktopRequestId(input.requestId);
    if (!isCommanderEvent(input.event, requestId)) {
      throw new DesktopProtocolError("Worker event does not match its request ID.");
    }
    return { type: input.type, requestId, event: input.event };
  }
  if (input.type === "result") {
    exactKeys(input, ["type", "requestId", "result"]);
    const requestId = parseDesktopRequestId(input.requestId);
    const result = record(input.result);
    if (result.requestId !== requestId || typeof result.ok !== "boolean") {
      throw new DesktopProtocolError("Worker result does not match its request ID.");
    }
    return { type: input.type, requestId, result: input.result as CommanderResult };
  }
  if (input.type === "cancel-accepted") {
    exactKeys(input, ["type", "requestId", "accepted"]);
    if (typeof input.accepted !== "boolean")
      throw new DesktopProtocolError("Invalid cancellation reply.");
    return {
      type: input.type,
      requestId: parseDesktopRequestId(input.requestId),
      accepted: input.accepted,
    };
  }
  if (input.type === "failed") {
    exactKeys(input, ["type", "requestId", "code", "message"]);
    if (typeof input.code !== "string" || typeof input.message !== "string") {
      throw new DesktopProtocolError("Invalid worker failure reply.");
    }
    return {
      type: input.type,
      ...(input.requestId === undefined
        ? {}
        : { requestId: parseDesktopRequestId(input.requestId) }),
      code: input.code,
      message: input.message,
    };
  }
  throw new DesktopProtocolError("Unknown desktop worker reply.");
}

/** The parsed URL when it is safe to hand to the user's browser, otherwise null. */
export function externalUrl(raw: string): string | null {
  const url = URL.parse(raw);
  return url && /^https?:$/.test(url.protocol) ? url.href : null;
}
