import {
  commanderApprovalAnswers,
  commanderApprovalDeciders,
  commanderApprovalKinds,
  commanderApprovalStates,
  commanderArtifactKinds,
  commanderFinishVerdicts,
  commanderPermissionProfiles,
  commanderProviders,
  commanderTaskKinds,
  commanderTaskStatuses,
  commanderTurnOutcomes,
  commanderWorkflowKinds,
  commanderWorkflowPhases,
  parseCommanderCommand,
  type CommanderCommand,
  type CommanderEvent,
  type CommanderResult,
} from "./commander.ts";
import { PROVIDER_REASONING_EFFORTS } from "./providerCli.ts";
import { desktopCommandTypes } from "./desktop.ts";

export const serverProtocolVersion = 1;
export const maxFrameBytes = 16 * 1024 * 1024;

type Check = (value: unknown) => boolean;
type Fields = Record<string, Check>;
const invalid = () => new TypeError("Invalid Commander server message.");
const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function exact(fields: Fields): Check {
  const entries = Object.entries(fields);
  return (value) =>
    plain(value) &&
    Object.keys(value).every((key) => Object.hasOwn(fields, key)) &&
    entries.every(([key, check]) => check(Object.hasOwn(value, key) ? value[key] : undefined));
}
const one =
  (...values: unknown[]): Check =>
  (value) =>
    values.includes(value);
const optional =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const list =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const number: Check = Number.isFinite;
const integer =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const count = integer();
const bool: Check = (value) => typeof value === "boolean";
const string: Check = (value) => typeof value === "string";
const text =
  (max: number): Check =>
  (value) =>
    typeof value === "string" && value.length > 0 && value.length <= max;
const id: Check = (value) =>
  typeof value === "string" && text(256)(value) && !/\p{Cc}/u.test(value);
const timestamp: Check = (value) =>
  typeof value === "string" &&
  text(64)(value) &&
  /^\d{4}-\d\d-\d\d(?:[Tt ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/u.test(
    value,
  ) &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10);
const homeId: Check = (value) => typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
const token: Check = (value) => typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value);
const pid = integer(1, 0xffffffff);
const queue = integer(1, 65536);
const protocolVersion = one(serverProtocolVersion);
const lifecycle = one("daemon", "on-demand");
const transport = exact({
  kind: one("named-pipe", "unix-socket"),
  path: (v) => typeof v === "string" && text(4096)(v) && !v.includes("\0"),
});
const lock = {
  protocolVersion,
  homeId,
  instanceId: id,
  pid,
  startedAt: timestamp,
  lifecycle,
  transport,
  binaryVersion: optional(text(128)),
};
const metadata = { ...lock, homeDir: text(4096), binaryVersion: text(128) };
const status = exact({
  ...metadata,
  activeConnections: count,
  activeRequests: count,
  activeSubscriptions: count,
  uptimeMs: count,
});

type Lifecycle = "daemon" | "on-demand";
export type CommanderServerTransport = { kind: "named-pipe" | "unix-socket"; path: string };
export type CommanderServerLockRecord = {
  protocolVersion: 1;
  instanceId: string;
  homeId: string;
  pid: number;
  startedAt: string;
  lifecycle: Lifecycle;
  transport: CommanderServerTransport;
  binaryVersion?: string;
};
export type CommanderServerMetadata = CommanderServerLockRecord & {
  homeDir: string;
  binaryVersion: string;
};
export type CommanderServerTokenRecord = {
  protocolVersion: 1;
  instanceId: string;
  token: string;
  createdAt: string;
};
export type CommanderServerStatus = CommanderServerMetadata & {
  activeConnections: number;
  activeRequests: number;
  activeSubscriptions: number;
  uptimeMs: number;
};

function parser<T>(check: Check) {
  return (value: unknown): T => {
    if (!check(value)) throw invalid();
    return value as T;
  };
}

export const parseServerLockRecord = parser<CommanderServerLockRecord>(exact(lock));
export const parseServerMetadata = parser<CommanderServerMetadata>(exact(metadata));
export const parseServerTokenRecord = parser<CommanderServerTokenRecord>(
  exact({ protocolVersion, instanceId: id, token, createdAt: timestamp }),
);
export const parseServerStatus = parser<CommanderServerStatus>(status);

export type CommanderServerRequest =
  | {
      type: "hello";
      protocolVersion: 1;
      homeId: string;
      token: string;
      clientKind: "cli" | "desktop" | "probe";
      clientVersion?: string;
      clientPid?: number;
      maxQueuedEvents?: number;
    }
  | { type: "ping" | "status" | "cancel"; requestId: string }
  | { type: "dispatch"; requestId: string; command: CommanderCommand }
  | {
      type: "subscribe";
      requestId: string;
      projectId?: string;
      taskId?: string;
      afterSequence?: number;
    }
  | { type: "unsubscribe"; requestId: string; subscriptionId: string }
  | { type: "shutdown"; requestId: string; ifIdle?: boolean; force?: boolean };

function tagged<T extends { type: string }>(variants: Record<T["type"], Fields>): Check {
  const checks = new Map(
    Object.entries<Fields>(variants).map(([type, fields]) => [
      type,
      exact({ type: one(type), ...fields }),
    ]),
  );
  return (value) =>
    plain(value) && typeof value.type === "string" && checks.get(value.type)?.(value) === true;
}

const request = { requestId: id };
const parseRequest = parser<CommanderServerRequest>(
  tagged<CommanderServerRequest>({
    hello: {
      protocolVersion,
      homeId,
      token,
      clientKind: one("cli", "desktop", "probe"),
      clientVersion: optional(text(128)),
      clientPid: optional(pid),
      maxQueuedEvents: optional(queue),
    },
    ping: request,
    status: request,
    cancel: request,
    dispatch: { ...request, command: plain },
    subscribe: {
      ...request,
      projectId: optional(id),
      taskId: optional(id),
      afterSequence: optional(count),
    },
    unsubscribe: { ...request, subscriptionId: id },
    shutdown: { ...request, ifIdle: optional(bool), force: optional(bool) },
  }),
);

export function parseServerRequest(value: unknown): CommanderServerRequest {
  const frame = parseRequest(value);
  return frame.type === "dispatch"
    ? { ...frame, command: parseCommanderCommand(frame.command) }
    : frame;
}

const provider = one(...commanderProviders);
const taskStatus = one(...commanderTaskStatuses);
const profile = one(...commanderPermissionProfiles);
const outcome = one(...commanderTurnOutcomes);
const effort = one(...PROVIDER_REASONING_EFFORTS);
const scope = exact({ kind: one("project", "task"), id: string });
const totals = exact({
  inputTokens: optional(count),
  outputTokens: optional(count),
  cachedInputTokens: optional(count),
  thinkingTokens: optional(count),
  totalTokens: optional(count),
});
const agentState = one("started", "completed", "failed");
const agentRole = one("user", "assistant");
const agent = exact({ id: string, state: agentState, name: optional(string) });
const message = exact({ id: string, state: one("message"), role: agentRole, text: string });
const approval = exact({
  id: string,
  taskId: string,
  turnId: string,
  provider,
  kind: one(...commanderApprovalKinds),
  target: string,
  reason: nullable(string),
  outsideSandbox: bool,
  canAllowThread: bool,
  state: one(...commanderApprovalStates),
  answer: nullable(one(...commanderApprovalAnswers)),
  decidedBy: nullable(one(...commanderApprovalDeciders)),
  requestedAt: string,
  answeredAt: nullable(string),
});
const eventFields = { requestId: id, eventSeq: count, at: string };
const projectFields = { ...eventFields, projectId: string };
const taskFields = { ...projectFields, taskId: string };
const turnFields = { ...taskFields, turnId: string };
const event = tagged<CommanderEvent>({
  "turn.prepared": { ...turnFields, provider, model: nullable(string) },
  "turn.text.delta": { ...turnFields, text: string, partId: optional(string) },
  "turn.text.part": { ...turnFields, partId: string, state: one("started", "completed") },
  "turn.session": { ...turnFields, sessionId: string },
  "turn.route": { ...turnFields, model: optional(string), reasoningEffort: optional(effort) },
  "turn.status": {
    ...turnFields,
    status: one("starting", "running", ...commanderTurnOutcomes),
    message: nullable(string),
  },
  "turn.finished": {
    ...turnFields,
    outcome,
    evidence: string,
    exitCode: nullable(integer(Number.MIN_SAFE_INTEGER)),
  },
  "turn.stop-requested": turnFields,
  "turn.subagent": { ...turnFields, agent: (v) => agent(v) || message(v) },
  "turn.activity": {
    ...turnFields,
    activity: one("command", "file", "search", "other"),
    state: agentState,
    target: optional(nullable(string)),
  },
  "turn.approval": {
    ...turnFields,
    state: one("required", "denied", "allowed", "expired"),
    message: string,
    tool: nullable(string),
    approval: optional(approval),
  },
  "turn.result": { ...turnFields, status: one("success", "error"), usage: nullable(totals) },
  "turn.usage": { ...turnFields, usage: totals },
  "turn.recovered": { ...turnFields, deliveryState: one("uncertain", "not-delivered") },
  "turn.reconciled": {
    ...turnFields,
    resolution: one("not-delivered", "delivered", "completed", "failed", "cancelled"),
  },
  "project.created": projectFields,
  "task.created": taskFields,
  "task.updated": {
    ...taskFields,
    status: taskStatus,
    changedFields: list(
      one(
        "title",
        "objective",
        "finishCondition",
        "status",
        "permissionProfile",
        "pinnedInstruction",
        "pinnedPath",
        "unread",
        "archivedAt",
      ),
    ),
  },
  "project.updated": {
    ...projectFields,
    changedFields: list(
      one("name", "objective", "githubRepo", "rootPath", "pstackEnabled", "deletedAt"),
    ),
  },
  "context.refresh": {
    ...eventFields,
    scope,
    status: one("started", "committed", "failed"),
    revision: nullable(count),
    message: nullable(string),
  },
});

const project = exact({
  pstackEnabled: bool,
  githubRepo: optional(string),
  id: string,
  rootPath: string,
  name: string,
  objective: string,
  createdAt: string,
  updatedAt: string,
});
const task = exact({
  archivedAt: nullable(string),
  unread: bool,
  id: string,
  projectId: string,
  title: string,
  objective: string,
  finishCondition: string,
  status: taskStatus,
  kind: one(...commanderTaskKinds),
  permissionProfile: profile,
  pinnedInstruction: string,
  pinnedPath: nullable(string),
  worktreePath: nullable(string),
  worktreeBranch: nullable(string),
  worktreeBase: nullable(string),
  createdAt: string,
  updatedAt: string,
  completedAt: nullable(string),
});
const turn = exact({
  id: string,
  taskId: string,
  ordinal: count,
  provider: one(...commanderProviders, "unknown"),
  model: nullable(string),
  reasoningEffort: optional(effort),
  used: optional(exact({ model: nullable(string), reasoningEffort: nullable(effort) })),
  sessionRef: nullable(string),
  permissionProfile: profile,
  pinnedInstruction: nullable(string),
  pinnedPath: nullable(string),
  executionRoot: nullable(string),
  finishVerdict: nullable(one(...commanderFinishVerdicts)),
  finishEvidence: nullable(string),
  deliveryState: one("not-started", "submitting", "delivered", "uncertain", "not-delivered"),
  outcome: nullable(outcome),
  reconciledAsDelivered: optional(bool),
  startedAt: nullable(string),
  finishedAt: nullable(string),
});
const messageIssue = exact({
  repo: string,
  number: integer(1),
  title: optional((v) => typeof v === "string" && v.length <= 1000),
});
const messages = list(
  exact({
    id: string,
    taskId: string,
    turnId: nullable(string),
    ordinal: count,
    role: one("user", "assistant", "system"),
    content: string,
    contentParts: optional(list(exact({ id: string, text: string, complete: bool }))),
    issue: optional(messageIssue),
    createdAt: string,
  }),
);
const json: Check = (v) =>
  v === null ||
  string(v) ||
  number(v) ||
  bool(v) ||
  (Array.isArray(v) ? v.every(json) : plain(v) && Object.values(v).every(json));
const handoff = exact({
  id: string,
  taskId: string,
  sourceTurnId: nullable(string),
  targetProvider: nullable(provider),
  targetModel: nullable(string),
  packet: json,
  status: one(
    "ready",
    "insufficient-budget",
    "dispatched",
    "uncertain",
    "not-delivered",
    "historical",
  ),
  createdAt: string,
  dispatchText: optional(nullable(string)),
});
const summary = {
  scope,
  revision: nullable(count),
  content: nullable(string),
  updatedAt: nullable(string),
};
const refreshed = exact({ ...summary, refresh: one("current", "failed", "empty") });
const route = { provider, model: optional(string) };
const workflow = exact({
  githubIssue: optional(exact({ repo: string, number: count })),
  kind: one(...commanderWorkflowKinds),
  tier: integer(1, 4),
  pstack: bool,
  phase: one(...commanderWorkflowPhases),
  plans: list(
    exact({
      ...route,
      taskId: string,
      turnId: nullable(string),
      text: string,
      outcome: string,
      reason: nullable(string),
      canResume: bool,
      totalTokens: nullable(count),
      cachedInputTokens: nullable(count),
    }),
  ),
  selectedTurnId: nullable(string),
  activeTaskId: string,
  checkpoint: string,
  routes: list(exact(route)),
});
const metric = exact({ tokens: nullable(count), reportedTurns: count });
const tokenUsage = exact({
  totalTokens: nullable(count),
  reportedTurns: count,
  turnCount: count,
  input: metric,
  output: metric,
  cachedInput: metric,
  outputRate: nullable(exact({ tokensPerSecond: number, measuredTurns: count })),
});
const panel = exact({
  id: string,
  projectId: string,
  prompt: string,
  providers: list(provider),
  judgeProvider: provider,
  judgeModel: nullable(string),
  judgeTaskId: nullable(string),
  judgeTurnId: nullable(string),
  judgeText: string,
  crossVendor: bool,
  seats: list(
    exact({
      provider,
      taskId: string,
      turnId: nullable(string),
      worktreePath: nullable(string),
      outcome: one(...commanderTurnOutcomes, "error"),
      assistantText: string,
      error: nullable(string),
    }),
  ),
  status: one("running", "completed", "failed"),
  createdAt: string,
  finishedAt: nullable(string),
});
const alias = exact({
  id: string,
  label: string,
  effortModels: optional(
    exact(Object.fromEntries(PROVIDER_REASONING_EFFORTS.map((key) => [key, optional(string)]))),
  ),
  defaultEffort: optional(effort),
});
const probe = exact({
  provider,
  executable: nullable(string),
  installed: bool,
  version: nullable(string),
  authentication: one("authenticated", "unauthenticated", "unknown", "unsupported"),
  models: list(string),
  capabilities: exact({
    start: one(true),
    resume: bool,
    stop: one(true),
    usage: bool,
    fullAccess: bool,
    modelAliases: optional(list(alias)),
    reasoningEfforts: optional(list(effort)),
  }),
  pstack: optional(exact({ installed: bool, path: nullable(string) })),
  lastRoute: optional(exact({ model: nullable(string), reasoningEffort: nullable(effort) })),
});
const git = exact({
  available: one(true),
  branch: nullable(string),
  files: list(
    exact({ path: string, added: nullable(count), removed: nullable(count), untracked: bool }),
  ),
  truncated: bool,
});
const noGit = exact({ available: one(false) });
const variants = [
  exact({
    overview: exact({
      git: (v) => git(v) || noGit(v),
      subagents: list(
        exact({
          id: string,
          turnId: string,
          provider: one("codex", "claude"),
          name: nullable(string),
          state: one("started", "completed", "failed", "unknown"),
          messages: list(exact({ role: agentRole, text: string })),
        }),
      ),
      truncated: bool,
    }),
  }),
  exact({ diff: exact({ path: string, patch: string, truncated: bool }) }),
  exact({
    name: one("commander"),
    usage: string,
    summary: string,
    commands: list(exact({ name: string, usage: string, summary: string })),
  }),
  exact({ projects: list(project) }),
  exact({
    issues: list(exact({ number: count, title: string, body: string })),
    githubRepo: string,
  }),
  exact({ repositories: list(exact({ nameWithOwner: string })) }),
  exact({
    pstackRepoReady: bool,
    emptyFolder: bool,
    originRepo: (value) => value === null || string(value),
  }),
  exact({ project, tasks: list(task) }),
  exact({ project, summaryRefresh: optional(refreshed) }),
  exact({ tasks: list(task) }),
  exact({
    task,
    messages: optional(messages),
    turns: optional(list(turn)),
    tokenUsage: optional(tokenUsage),
    workflow: optional(workflow),
  }),
  exact({ tokenUsage }),
  exact({ messages, nextAfterOrdinal: optional(nullable(count)) }),
  exact({
    events: list(
      exact({
        sequence: count,
        projectId: nullable(string),
        requestId: nullable(string),
        turnId: nullable(string),
        kind: string,
        payload: json,
        at: string,
        historyLayer: one("projected", "orchestration", "native", "commander"),
        sourceKind: string,
        sourceId: nullable(string),
        sourceSequence: nullable(string),
      }),
    ),
    nextAfterSequence: nullable(count),
  }),
  exact({ summary: exact(summary) }),
  exact({ handoff }),
  exact({ providers: list(probe) }),
  exact({ provider: probe }),
  exact({
    usage: exact({
      provider,
      supported: bool,
      observedAt: string,
      source: one("live", "cached", "stale", "unavailable"),
      windows: list(
        exact({
          label: string,
          usedPercent: optional(number),
          remaining: optional(number),
          limit: optional(number),
          resetsAt: optional(string),
          remainingPercent: optional(number),
          resetInSeconds: optional(number),
        }),
      ),
      message: nullable(string),
      recordedTotals: totals,
    }),
  }),
  exact({
    turn,
    task,
    assistantText: optional(string),
    handoff: optional(handoff),
    summaryRefresh: optional(exact({ task: refreshed, project: refreshed })),
  }),
  exact({ turn, stopRequested: bool }),
  exact({ approvals: list(approval) }),
  exact({ approval }),
  exact({ turn, reconciliation: json }),
  exact({
    task,
    summaryRefresh: exact({ task: optional(refreshed), project: optional(refreshed) }),
  }),
  exact({
    worktree: exact({
      taskId: string,
      active: bool,
      exists: bool,
      worktreePath: nullable(string),
      branch: nullable(string),
      baseBranch: nullable(string),
      dirty: bool,
      head: nullable(string),
    }),
    task,
    removed: optional(bool),
    dryRun: optional(bool),
    message: optional(string),
  }),
  exact({ panel }),
  exact({ panels: list(panel) }),
  exact({
    doctor: exact({
      projectId: string,
      rootPath: string,
      ready: bool,
      checks: list(
        exact({
          id: string,
          status: one("ok", "warn", "missing"),
          detail: string,
          fix: nullable(string),
        }),
      ),
    }),
  }),
  exact({
    artifacts: list(
      exact({
        id: string,
        turnId: string,
        taskId: string,
        kind: one(...commanderArtifactKinds),
        pathOrUrl: string,
        label: string,
        source: one("activity", "workspace", "output"),
        createdAt: string,
      }),
    ),
  }),
  exact({
    decisions: list(
      exact({
        ts: string,
        phase: string,
        decision: string,
        why: string,
        evidence: string,
        result: string,
      }),
    ),
    sourcePath: nullable(string),
  }),
  exact({ ok: one(true), message: string }),
];
const command = one(...desktopCommandTypes, "help", "tasks.usage");
const success = exact({
  ...request,
  ok: one(true),
  command,
  value: (v) => variants.some((check) => check(v)),
});
const failure = exact({
  ...request,
  ok: one(false),
  command: optional(command),
  error: exact({ code: string, message: string, details: optional(json) }),
});

type Stream = { requestId?: string; subscriptionId?: string };
export type CommanderServerReply =
  | {
      type: "hello.ok";
      protocolVersion: 1;
      instanceId: string;
      homeId: string;
      homeDir: string;
      lifecycle: Lifecycle;
      maxFrameBytes: number;
      maxQueuedEvents: number;
      serverVersion: string;
    }
  | { type: "pong"; requestId: string; at: string }
  | { type: "status.ok"; requestId: string; status: CommanderServerStatus }
  | (Stream & { type: "event"; event: CommanderEvent })
  | (Stream & {
      type: "events.dropped";
      droppedCount: number;
      lastEventSeq?: number;
      reason: string;
    })
  | { type: "result"; requestId: string; result: CommanderResult }
  | { type: "cancel.ok"; requestId: string; accepted: boolean }
  | { type: "subscribe.ok"; requestId: string; subscriptionId: string }
  | { type: "unsubscribe.ok"; requestId: string; subscriptionId: string; removed: boolean }
  | { type: "shutdown.ok"; requestId: string; accepted: boolean; reason?: string }
  | { type: "error"; requestId?: string; code: string; message: string; details?: unknown };

const stream = { requestId: optional(id), subscriptionId: optional(id) };
const parseReply = parser<CommanderServerReply>(
  tagged<CommanderServerReply>({
    "hello.ok": {
      protocolVersion,
      instanceId: id,
      homeId,
      homeDir: text(4096),
      lifecycle,
      maxFrameBytes: integer(1, maxFrameBytes),
      maxQueuedEvents: queue,
      serverVersion: text(128),
    },
    pong: { ...request, at: timestamp },
    "status.ok": { ...request, status },
    event: { ...stream, event },
    "events.dropped": {
      ...stream,
      droppedCount: integer(1),
      lastEventSeq: optional(count),
      reason: text(256),
    },
    result: { ...request, result: (v) => success(v) || failure(v) },
    "cancel.ok": { ...request, accepted: bool },
    "subscribe.ok": { ...request, subscriptionId: id },
    "unsubscribe.ok": { ...request, subscriptionId: id, removed: bool },
    "shutdown.ok": { ...request, accepted: bool, reason: optional(text(128)) },
    error: {
      requestId: optional(id),
      code: text(128),
      message: text(10_000),
      details: optional(json),
    },
  }),
);

export function parseServerReply(value: unknown): CommanderServerReply {
  const reply = parseReply(value);
  if (
    (reply.type === "event" || reply.type === "events.dropped") &&
    !reply.requestId &&
    !reply.subscriptionId
  )
    throw invalid();
  if (reply.type === "event" && reply.requestId && reply.event.requestId !== reply.requestId)
    throw invalid();
  if (reply.type === "result" && reply.result.requestId !== reply.requestId) throw invalid();
  return reply;
}
