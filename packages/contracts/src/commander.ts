/** Public command and event protocol shared by the Commander CLI and desktop worker. */

import {
  PROVIDER_IDS,
  PROVIDER_PERMISSION_PROFILES,
  type ProviderId,
  type ProviderModelAlias,
  type ProviderPermissionProfile,
  type ProviderReasoningEffort,
  type ProviderSubagent,
  type ProviderUsageWindow,
  type ProviderUsageTotals,
  isProviderReasoningEffort,
} from "./providerCli.ts";

export const commanderProviders = PROVIDER_IDS;
export type CommanderProvider = ProviderId;

export const commanderPermissionProfiles = PROVIDER_PERMISSION_PROFILES;
export type CommanderPermissionProfile = ProviderPermissionProfile;

export const commanderTaskStatuses = ["open", "active", "paused", "blocked", "completed"] as const;
export type CommanderTaskStatus = (typeof commanderTaskStatuses)[number];

export const commanderTaskKinds = ["standard", "seat"] as const;
export type CommanderTaskKind = (typeof commanderTaskKinds)[number];

export const commanderWorkflowKinds = ["feature", "bug"] as const;
export type CommanderWorkflowKind = (typeof commanderWorkflowKinds)[number];

export const commanderWorkflowPhases = [
  "planning",
  "compare",
  "implementing",
  "implemented",
  "verifying",
  "reviewed",
  "paused",
] as const;
export type CommanderWorkflowPhase = (typeof commanderWorkflowPhases)[number];

export type CommanderRoute = {
  provider: CommanderProvider;
  model?: string;
};

export type CommanderPlan = CommanderRoute & {
  taskId: string;
  turnId: string | null;
  text: string;
  outcome: string;
  reason: string | null;
  canResume: boolean;
  totalTokens: number | null;
  cachedInputTokens: number | null;
};

export type GitHubIssueRef = { repo: string; number: number };

export type CommanderMessageIssue = {
  repo: string;
  number: number;
  title?: string;
};

export type CommanderWorkflow = {
  githubIssue?: GitHubIssueRef;
  kind: CommanderWorkflowKind;
  tier: 1 | 2 | 3 | 4;
  pstack: boolean;
  phase: CommanderWorkflowPhase;
  plans: readonly CommanderPlan[];
  selectedTurnId: string | null;
  activeTaskId: string;
  checkpoint: string;
  routes: readonly CommanderRoute[];
};

export const commanderTurnOutcomes = ["completed", "failed", "cancelled", "uncertain"] as const;
export type CommanderTurnOutcome = (typeof commanderTurnOutcomes)[number];

export const commanderFinishVerdicts = ["met", "not-met", "inconclusive"] as const;
export type CommanderFinishVerdict = (typeof commanderFinishVerdicts)[number];

export const commanderArtifactKinds = [
  "screenshot",
  "video",
  "trace",
  "decision-log",
  "pr-link",
  "file",
] as const;
export type CommanderArtifactKind = (typeof commanderArtifactKinds)[number];

export type CommanderSummaryScope = { kind: "project"; id: string } | { kind: "task"; id: string };

export type CommanderReconciliationResolution =
  | "not-delivered"
  | "delivered"
  | "completed"
  | "failed"
  | "cancelled";

export const commanderApprovalKinds = ["command", "file-change", "file-read", "other"] as const;
export const commanderApprovalStates = ["pending", "allowed", "declined", "expired"] as const;
export const commanderApprovalAnswers = ["allow-once", "allow-thread", "decline"] as const;
export type CommanderApprovalAnswer = (typeof commanderApprovalAnswers)[number];
export const commanderApprovalDeciders = [
  "user",
  "thread-rule",
  "skill-folder",
  "read-only",
  "stop",
  "commander",
] as const;

/** One provider permission request. */
export type CommanderApproval = {
  id: string;
  taskId: string;
  turnId: string;
  provider: CommanderProvider;
  kind: (typeof commanderApprovalKinds)[number];
  /** The exact command or path, with recognized credentials removed. */
  target: string;
  reason: string | null;
  outsideSandbox: boolean;
  canAllowThread: boolean;
  state: (typeof commanderApprovalStates)[number];
  answer: CommanderApprovalAnswer | null;
  decidedBy: (typeof commanderApprovalDeciders)[number] | null;
  requestedAt: string;
  answeredAt: string | null;
};

export type CommanderCommand =
  | { type: "help"; topic?: string }
  | { type: "projects.list" }
  | {
      type: "projects.create";
      pstackEnabled?: boolean;
      rootPath: string;
      name?: string;
      objective?: string;
      githubRepo?: string;
    }
  | { type: "projects.get"; projectId: string }
  | { type: "projects.delete"; projectId: string }
  | { type: "projects.doctor"; projectId: string }
  | {
      type: "projects.update";
      projectId: string;
      name?: string;
      objective?: string;
      githubRepo?: string;
      rootPath?: string;
      pstackEnabled?: boolean;
    }
  | { type: "projects.issues"; projectId: string }
  | { type: "projects.repositories" }
  | { type: "projects.inspect"; rootPath: string }
  | { type: "projects.clone"; githubRepo: string; rootPath: string }
  | {
      type: "tasks.list";
      projectId: string;
      status?: CommanderTaskStatus;
      archived?: boolean;
      unreadOnly?: boolean;
    }
  | {
      type: "tasks.create";
      projectId: string;
      title: string;
      objective?: string;
      finishCondition?: string;
      permissionProfile?: CommanderPermissionProfile;
      pinnedInstruction?: string;
      pinnedPath?: string | null;
      kind?: CommanderTaskKind;
    }
  | { type: "tasks.get"; taskId: string }
  | { type: "tasks.archive"; taskId: string; archived: boolean }
  | { type: "tasks.delete"; taskId: string }
  | { type: "tasks.usage"; taskId: string }
  | { type: "tasks.overview"; taskId: string }
  | { type: "tasks.diff"; taskId: string; path: string }
  | {
      type: "tasks.update";
      taskId: string;
      title?: string;
      objective?: string;
      finishCondition?: string;
      status?: CommanderTaskStatus;
      permissionProfile?: CommanderPermissionProfile;
      pinnedInstruction?: string;
      pinnedPath?: string | null;
      unread?: boolean;
    }
  | { type: "tasks.worktree.create"; taskId: string; baseBranch?: string }
  | { type: "tasks.worktree.status"; taskId: string }
  | { type: "tasks.worktree.remove"; taskId: string; dryRun?: boolean }
  | { type: "history.get"; taskId: string; afterOrdinal?: number; limit?: number }
  | { type: "history.search"; projectId: string; query: string; limit?: number }
  | {
      type: "events.get";
      taskId: string;
      afterSequence?: number;
      requestId?: string;
      limit?: number;
    }
  | { type: "summaries.get"; scope: CommanderSummaryScope }
  | { type: "summaries.refresh"; scope: CommanderSummaryScope }
  | { type: "handoffs.prepare"; taskId: string; currentRequest: string; maxChars?: number }
  | {
      type: "recall.prepare";
      taskId: string;
      scope?: "task" | "project";
      days?: number;
      query?: string;
      maxChars?: number;
    }
  | { type: "providers.list" }
  | { type: "providers.probe"; provider: CommanderProvider }
  | { type: "providers.configure"; provider: CommanderProvider; executable?: string | null }
  | { type: "providers.usage"; provider: CommanderProvider; refresh?: boolean; cacheOnly?: boolean }
  | {
      type: "turns.start";
      taskId: string;
      provider: CommanderProvider;
      model?: string;
      reasoningEffort?: ProviderReasoningEffort;
      prompt: string;
      displayPrompt?: string;
      githubIssue?: CommanderMessageIssue;
      recallHandoffId?: string;
    }
  | {
      type: "turns.continue";
      taskId: string;
      provider: CommanderProvider;
      model?: string;
      reasoningEffort?: ProviderReasoningEffort;
      prompt?: string;
      recallHandoffId?: string;
    }
  | {
      type: "turns.resume";
      taskId: string;
      sourceTurnId: string;
      provider: CommanderProvider;
      model?: string;
      reasoningEffort?: ProviderReasoningEffort;
      prompt: string;
    }
  | {
      type: "turns.handoff";
      sourceTurnId: string;
      provider: CommanderProvider;
      model?: string;
      reasoningEffort?: ProviderReasoningEffort;
      prompt: string;
    }
  | { type: "turns.stop"; turnId: string }
  | { type: "approvals.list"; taskId?: string }
  | { type: "approvals.answer"; approvalId: string; answer: CommanderApprovalAnswer }
  | {
      type: "turns.reconcile";
      turnId: string;
      resolution: CommanderReconciliationResolution;
      evidence: string;
    }
  | {
      type: "panels.run";
      projectId: string;
      prompt: string;
      providers: readonly CommanderProvider[];
      judgeProvider: CommanderProvider;
      judgeModel?: string;
      useWorktrees?: boolean;
      baseBranch?: string;
    }
  | {
      type: "workflows.plan";
      githubIssue?: GitHubIssueRef;
      projectId: string;
      title: string;
      objective: string;
      displayPrompt?: string;
      kind: CommanderWorkflowKind;
      tier: 1 | 2 | 3 | 4;
      planners: readonly CommanderRoute[];
      pstack: boolean;
      useWorktrees: boolean;
      pinnedInstruction?: string;
      finishCondition?: string;
    }
  | {
      type: "workflows.implement";
      taskId: string;
      planTurnId: string;
      implementer: CommanderRoute;
      allowWorkspaceWrite: true;
      fallbacks: readonly CommanderRoute[];
    }
  | { type: "workflows.verify"; taskId: string; verifier: CommanderRoute }
  | { type: "workflows.synthesize"; taskId: string; judge: CommanderRoute }
  | { type: "panels.get"; panelId: string }
  | { type: "panels.list"; projectId: string }
  | { type: "artifacts.list"; taskId: string; turnId?: string }
  | { type: "decisions.get"; taskId: string };

export type CommanderJson =
  | null
  | boolean
  | number
  | string
  | readonly CommanderJson[]
  | { readonly [key: string]: CommanderJson };

export type CommanderEvent =
  | {
      type: "turn.prepared";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      provider: CommanderProvider;
      model: string | null;
    }
  | {
      type: "turn.text.delta";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      text: string;
      partId?: string;
    }
  | {
      type: "turn.text.part";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      partId: string;
      state: "started" | "completed";
    }
  | {
      type: "turn.session";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      sessionId: string;
    }
  | {
      type: "turn.route";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      model?: string;
      reasoningEffort?: ProviderReasoningEffort;
    }
  | {
      type: "turn.status";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      status: "starting" | "running" | "completed" | "failed" | "cancelled" | "uncertain";
      message: string | null;
    }
  | {
      type: "turn.finished";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      outcome: CommanderTurnOutcome;
      evidence: string;
      exitCode: number | null;
    }
  | {
      type: "turn.stop-requested";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
    }
  | {
      type: "turn.subagent";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      agent: ProviderSubagent;
    }
  | {
      type: "turn.activity";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      activity: "command" | "file" | "search" | "other";
      state: "started" | "completed" | "failed";
      target?: string | null;
    }
  | {
      type: "turn.approval";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      state: "required" | "denied" | "allowed" | "expired";
      message: string;
      tool: string | null;
      /** Absent on events stored before requests could be answered. */
      approval?: CommanderApproval;
    }
  | {
      type: "turn.result";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      status: "success" | "error";
      usage: ProviderUsageTotals | null;
    }
  | {
      type: "turn.usage";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      usage: ProviderUsageTotals;
    }
  | {
      type: "turn.recovered";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      deliveryState: "uncertain" | "not-delivered";
    }
  | {
      type: "turn.reconciled";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      turnId: string;
      resolution: CommanderReconciliationResolution;
    }
  | {
      type: "task.updated";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
      status: CommanderTaskStatus;
      changedFields: readonly (
        | "title"
        | "objective"
        | "finishCondition"
        | "status"
        | "permissionProfile"
        | "pinnedInstruction"
        | "pinnedPath"
        | "unread"
        | "archivedAt"
      )[];
    }
  | {
      type: "project.updated";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      changedFields: readonly (
        | "name"
        | "objective"
        | "githubRepo"
        | "rootPath"
        | "pstackEnabled"
        | "deletedAt"
      )[];
    }
  | {
      type: "project.created";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
    }
  | {
      type: "task.created";
      requestId: string;
      eventSeq: number;
      at: string;
      projectId: string;
      taskId: string;
    }
  | {
      type: "context.refresh";
      requestId: string;
      eventSeq: number;
      at: string;
      scope: CommanderSummaryScope;
      status: "started" | "committed" | "failed";
      revision: number | null;
      message: string | null;
    };

export type CommanderTurnArtifact = {
  id: string;
  turnId: string;
  taskId: string;
  kind: CommanderArtifactKind;
  pathOrUrl: string;
  label: string;
  source: "activity" | "workspace" | "output";
  createdAt: string;
};

export type CommanderDecisionRow = {
  ts: string;
  phase: string;
  decision: string;
  why: string;
  evidence: string;
  result: string;
};

export type CommanderDoctorCheck = {
  id: string;
  status: "ok" | "warn" | "missing";
  detail: string;
  fix: string | null;
};

export type CommanderProjectDoctor = {
  projectId: string;
  rootPath: string;
  ready: boolean;
  checks: readonly CommanderDoctorCheck[];
};

export type GitHubIssue = { number: number; title: string; body: string };
export type GitHubRepository = { nameWithOwner: string };

export type CommanderProject = {
  pstackEnabled: boolean;
  githubRepo?: string;
  id: string;
  rootPath: string;
  name: string;
  objective: string;
  createdAt: string;
  updatedAt: string;
};

export type CommanderGitSummary =
  | { available: false }
  | {
      available: true;
      branch: string | null;
      files: readonly {
        path: string;
        added: number | null;
        removed: number | null;
        untracked: boolean;
      }[];
      truncated: boolean;
    };

export type CommanderGitDiff = { path: string; patch: string; truncated: boolean };

export type CommanderSubagent = {
  id: string;
  turnId: string;
  provider: "codex" | "claude";
  name: string | null;
  state: "started" | "completed" | "failed" | "unknown";
  messages: readonly { role: "user" | "assistant"; text: string }[];
};

export type CommanderTaskOverview = {
  git: CommanderGitSummary;
  subagents: readonly CommanderSubagent[];
  truncated: boolean;
};

export type CommanderWorktreeStatus = {
  taskId: string;
  active: boolean;
  exists: boolean;
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  dirty: boolean;
  head: string | null;
};

export type CommanderTask = {
  archivedAt: string | null;
  unread: boolean;
  id: string;
  projectId: string;
  title: string;
  objective: string;
  finishCondition: string;
  status: CommanderTaskStatus;
  kind: CommanderTaskKind;
  permissionProfile: CommanderPermissionProfile;
  pinnedInstruction: string;
  pinnedPath: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  worktreeBase: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
};

export type CommanderPanelSeatResult = {
  provider: CommanderProvider;
  taskId: string;
  turnId: string | null;
  worktreePath: string | null;
  outcome: CommanderTurnOutcome | "error";
  assistantText: string;
  error: string | null;
};

export type CommanderPanel = {
  id: string;
  projectId: string;
  prompt: string;
  providers: readonly CommanderProvider[];
  judgeProvider: CommanderProvider;
  judgeModel: string | null;
  judgeTaskId: string | null;
  judgeTurnId: string | null;
  judgeText: string;
  crossVendor: boolean;
  seats: readonly CommanderPanelSeatResult[];
  status: "running" | "completed" | "failed";
  createdAt: string;
  finishedAt: string | null;
};

export type CommanderMessage = {
  id: string;
  taskId: string;
  turnId: string | null;
  ordinal: number;
  role: "user" | "assistant" | "system";
  content: string;
  contentParts?: readonly CommanderMessagePart[];
  issue?: CommanderMessageIssue;
  createdAt: string;
};

export type CommanderMessagePart = {
  id: string;
  text: string;
  complete: boolean;
};

export type CommanderTurn = {
  id: string;
  taskId: string;
  ordinal: number;
  provider: CommanderProvider | "unknown";
  model: string | null;
  reasoningEffort?: ProviderReasoningEffort;
  /** What the provider reported using. `model` and `reasoningEffort` are what was asked for. */
  used?: { model: string | null; reasoningEffort: ProviderReasoningEffort | null };
  sessionRef: string | null;
  permissionProfile: CommanderPermissionProfile;
  pinnedInstruction: string | null;
  pinnedPath: string | null;
  executionRoot: string | null;
  finishVerdict: CommanderFinishVerdict | null;
  finishEvidence: string | null;
  deliveryState: "not-started" | "submitting" | "delivered" | "uncertain" | "not-delivered";
  outcome: CommanderTurnOutcome | null;
  reconciledAsDelivered?: boolean;
  startedAt: string | null;
  finishedAt: string | null;
};

export type CommanderSummary = {
  scope: CommanderSummaryScope;
  revision: number | null;
  content: string | null;
  updatedAt: string | null;
};

export type CommanderHandoff = {
  id: string;
  taskId: string;
  sourceTurnId: string | null;
  targetProvider: CommanderProvider | null;
  targetModel: string | null;
  packet: CommanderJson;
  status:
    | "ready"
    | "insufficient-budget"
    | "dispatched"
    | "uncertain"
    | "not-delivered"
    | "historical";
  createdAt: string;
  dispatchText?: string | null;
};

export type CommanderStoredEvent = {
  sequence: number;
  projectId: string | null;
  requestId: string | null;
  turnId: string | null;
  kind: string;
  payload: CommanderJson;
  at: string;
  historyLayer: "projected" | "orchestration" | "native" | "commander";
  sourceKind: string;
  sourceId: string | null;
  sourceSequence: string | null;
};

export type CommanderHelp = {
  name: "commander";
  usage: string;
  summary: string;
  commands: readonly { name: string; summary: string; usage: string }[];
};

export type CommanderValue =
  | { overview: CommanderTaskOverview }
  | { diff: CommanderGitDiff }
  | CommanderHelp
  | { projects: readonly CommanderProject[] }
  | { issues: readonly GitHubIssue[]; githubRepo: string }
  | { repositories: readonly GitHubRepository[] }
  | { project: CommanderProject; tasks: readonly CommanderTask[] }
  | { project: CommanderProject }
  | { tasks: readonly CommanderTask[] }
  | {
      task: CommanderTask;
      messages?: readonly CommanderMessage[];
      turns?: readonly CommanderTurn[];
      tokenUsage?: CommanderTaskUsage;
      workflow?: CommanderWorkflow;
    }
  | { tokenUsage: CommanderTaskUsage }
  | { messages: readonly CommanderMessage[]; nextAfterOrdinal: number | null }
  | { messages: readonly CommanderMessage[] }
  | { events: readonly CommanderStoredEvent[]; nextAfterSequence: number | null }
  | { summary: CommanderSummary }
  | { handoff: CommanderHandoff }
  | { providers: readonly CommanderProviderStatus[] }
  | { provider: CommanderProviderStatus }
  | { usage: CommanderProviderUsage }
  | { turn: CommanderTurn; task: CommanderTask }
  | {
      turn: CommanderTurn;
      task: CommanderTask;
      assistantText?: string;
      handoff?: CommanderHandoff;
      summaryRefresh?: {
        task: CommanderSummary & { refresh: "current" | "failed" | "empty" };
        project: CommanderSummary & { refresh: "current" | "failed" | "empty" };
      };
    }
  | { turn: CommanderTurn; stopRequested: boolean }
  | { approvals: readonly CommanderApproval[] }
  | { approval: CommanderApproval }
  | { turn: CommanderTurn; reconciliation: CommanderJson }
  | {
      task: CommanderTask;
      workflow: CommanderWorkflow;
    }
  | {
      task: CommanderTask;
      summaryRefresh?: {
        task?: CommanderSummary & { refresh: "current" | "failed" | "empty" };
        project?: CommanderSummary & { refresh: "current" | "failed" | "empty" };
      };
    }
  | {
      project: CommanderProject;
      summaryRefresh?: CommanderSummary & { refresh: "current" | "failed" | "empty" };
    }
  | {
      worktree: CommanderWorktreeStatus;
      task: CommanderTask;
      removed?: boolean;
      dryRun?: boolean;
      message?: string;
    }
  | { panel: CommanderPanel }
  | { panels: readonly CommanderPanel[] }
  | { doctor: CommanderProjectDoctor }
  | { pstackRepoReady: boolean; emptyFolder: boolean; originRepo: string | null }
  | { artifacts: readonly CommanderTurnArtifact[] }
  | { decisions: readonly CommanderDecisionRow[]; sourcePath: string | null }
  | { ok: true; message: string };

export type CommanderProviderStatus = {
  provider: CommanderProvider;
  /** Route of the newest turn sent to this provider; clients preselect it. */
  lastRoute?: { model: string | null; reasoningEffort: ProviderReasoningEffort | null };
  executable: string | null;
  installed: boolean;
  version: string | null;
  authentication: "authenticated" | "unauthenticated" | "unknown" | "unsupported";
  models: readonly string[];
  capabilities: {
    start: true;
    resume: boolean;
    stop: true;
    usage: boolean;
    fullAccess: boolean;
    modelAliases?: ReadonlyArray<ProviderModelAlias>;
    reasoningEfforts?: ReadonlyArray<ProviderReasoningEffort>;
  };
  pstack?: {
    installed: boolean;
    path: string | null;
  };
};

export type CommanderTaskUsage = {
  totalTokens: number | null;
  reportedTurns: number;
  turnCount: number;
  input: CommanderTaskUsageMetric;
  output: CommanderTaskUsageMetric;
  cachedInput: CommanderTaskUsageMetric;
  outputRate: { tokensPerSecond: number; measuredTurns: number } | null;
};

export type CommanderTaskUsageMetric = {
  tokens: number | null;
  reportedTurns: number;
};

export type CommanderProviderUsage = {
  provider: CommanderProvider;
  supported: boolean;
  observedAt: string;
  source: "live" | "cached" | "stale" | "unavailable";
  windows: readonly (ProviderUsageWindow & {
    remainingPercent?: number;
    resetInSeconds?: number;
  })[];
  message: string | null;
  recordedTotals: ProviderUsageTotals;
};

export type CommanderResult =
  | { ok: true; command: CommanderCommand["type"]; requestId: string; value: CommanderValue }
  | {
      ok: false;
      command?: CommanderCommand["type"];
      requestId: string;
      error: { code: string; message: string; details?: CommanderJson };
    };

export class CommanderInputError extends TypeError {
  readonly code = "INVALID_COMMAND";

  constructor(message: string) {
    super(message);
    this.name = "CommanderInputError";
  }
}

const taskStatusSet = new Set<string>(commanderTaskStatuses);
const taskKindSet = new Set<string>(commanderTaskKinds);
const workflowKindSet = new Set<string>(commanderWorkflowKinds);
const providerSet = new Set<string>(commanderProviders);
const permissionProfileSet = new Set<string>(commanderPermissionProfiles);

export function parseGitHubRepo(value: unknown): string {
  if (typeof value !== "string") return inputError("githubRepo", "must be a GitHub repository");
  const repo = value
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/$/, "")
    .replace(/\.git$/i, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo))
    return inputError("githubRepo", "must be owner/repository or a GitHub.com repository URL");
  return repo;
}

function inputError(field: string, expectation: string): never {
  throw new CommanderInputError(`${field} ${expectation}`);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return inputError("command", "must be an object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return inputError("command", "must be a plain object");
  }
  return value as Record<string, unknown>;
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) inputError(key, "is not supported");
  }
}

function requiredString(record: Record<string, unknown>, key: string, max = 10_000): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    return inputError(key, `must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  max = 10_000,
): string | undefined {
  if (record[key] === undefined) return undefined;
  return requiredString(record, key, max);
}

function optionalText(
  record: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  if (record[key] === undefined) return undefined;
  const value = record[key];
  if (typeof value !== "string" || value.length > max) {
    return inputError(key, `must be a string of at most ${max} characters`);
  }
  return value;
}

function requiredText(record: Record<string, unknown>, key: string, max: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.length > max) {
    return inputError(key, `must be a string of at most ${max} characters`);
  }
  return value;
}

function optionalNullableString(
  record: Record<string, unknown>,
  key: string,
  max: number,
): string | null | undefined {
  if (record[key] === undefined || record[key] === null) return record[key] as null | undefined;
  return requiredString(record, key, max);
}

function provider(record: Record<string, unknown>): CommanderProvider {
  const value = requiredString(record, "provider", 32);
  if (!providerSet.has(value))
    return inputError("provider", "must be codex, claude, or antigravity");
  return value as CommanderProvider;
}

function route(value: unknown): CommanderRoute {
  const record = asRecord(value);
  exactKeys(record, ["provider", "model"]);
  const providerValue = provider(record);
  const model = optionalString(record, "model", 128);
  if (model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(model))
    return inputError("model", "must be a model ID");
  return { provider: providerValue, ...(model === undefined ? {} : { model }) };
}

function routes(
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): readonly CommanderRoute[] {
  const value = record[key];
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    return inputError(key, `must be an array of ${min} to ${max} provider routes`);
  }
  const result = value.map((entry) => route(entry));
  const providers = new Set(result.map((entry) => entry.provider));
  if (providers.size !== result.length)
    return inputError(key, "must not contain duplicate providers");
  return result;
}

function requiredBoolean(record: Record<string, unknown>, key: string): boolean {
  if (typeof record[key] !== "boolean") return inputError(key, "must be boolean");
  return record[key] as boolean;
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  return record[key] === undefined ? undefined : requiredBoolean(record, key);
}

function workflowKind(record: Record<string, unknown>): CommanderWorkflowKind {
  const value = requiredString(record, "kind", 32);
  if (!workflowKindSet.has(value)) return inputError("kind", "must be feature or bug");
  return value as CommanderWorkflowKind;
}

function workflowTier(record: Record<string, unknown>): 1 | 2 | 3 | 4 {
  const value = record.tier;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 4) {
    return inputError("tier", "must be an integer from 1 to 4");
  }
  return value as 1 | 2 | 3 | 4;
}

function status(record: Record<string, unknown>): CommanderTaskStatus | undefined {
  if (record.status === undefined) return undefined;
  if (typeof record.status !== "string" || !taskStatusSet.has(record.status)) {
    return inputError("status", `must be one of ${commanderTaskStatuses.join(", ")}`);
  }
  return record.status as CommanderTaskStatus;
}

function optionalTaskKind(record: Record<string, unknown>): CommanderTaskKind | undefined {
  if (record.kind === undefined) return undefined;
  if (typeof record.kind !== "string" || !taskKindSet.has(record.kind)) {
    return inputError("kind", `must be one of ${commanderTaskKinds.join(", ")}`);
  }
  return record.kind as CommanderTaskKind;
}

function providerList(record: Record<string, unknown>, key: string): readonly CommanderProvider[] {
  const value = record[key];
  if (!Array.isArray(value) || value.length < 2 || value.length > 6) {
    return inputError(key, "must be an array of 2 to 6 providers");
  }
  const result: CommanderProvider[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !providerSet.has(entry)) {
      return inputError(key, "must contain only codex, claude, or antigravity");
    }
    result.push(entry as CommanderProvider);
  }
  return result;
}

function optionalPermissionProfile(
  record: Record<string, unknown>,
): CommanderPermissionProfile | undefined {
  if (record.permissionProfile === undefined) return undefined;
  if (
    typeof record.permissionProfile !== "string" ||
    !permissionProfileSet.has(record.permissionProfile)
  ) {
    return inputError(
      "permissionProfile",
      `must be one of ${commanderPermissionProfiles.join(", ")}`,
    );
  }
  return record.permissionProfile as CommanderPermissionProfile;
}

function optionalReasoningEffort(
  record: Record<string, unknown>,
): ProviderReasoningEffort | undefined {
  if (record.reasoningEffort === undefined) return undefined;
  if (!isProviderReasoningEffort(record.reasoningEffort)) {
    return inputError("reasoningEffort", "must be low, medium, high, xhigh, or max");
  }
  return record.reasoningEffort;
}

function optionalCount(
  record: Record<string, unknown>,
  key: string,
  max: number,
): number | undefined {
  if (record[key] === undefined) return undefined;
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    return inputError(key, `must be an integer from 0 to ${max}`);
  }
  return value;
}

export function parseGitHubIssueRef(value: unknown): GitHubIssueRef {
  const ref = asRecord(value);
  exactKeys(ref, ["repo", "number"]);
  const number = optionalCount(ref, "number", Number.MAX_SAFE_INTEGER);
  if (!number) return inputError("number", "must be a positive issue number");
  return { repo: parseGitHubRepo(ref.repo), number };
}

export function parseCommanderMessageIssue(value: unknown): CommanderMessageIssue {
  const ref = asRecord(value);
  exactKeys(ref, ["repo", "number", "title"]);
  const number = optionalCount(ref, "number", Number.MAX_SAFE_INTEGER);
  if (!number) return inputError("number", "must be a positive issue number");
  const title = optionalText(ref, "title", 1000);
  return {
    repo: parseGitHubRepo(ref.repo),
    number,
    ...(title === undefined ? {} : { title }),
  };
}

function optionalLimit(record: Record<string, unknown>, key: string): number | undefined {
  const value = optionalCount(record, key, 1000);
  if (value === 0) return inputError(key, "must be at least 1");
  return value;
}

function summaryScope(value: unknown): CommanderSummaryScope {
  const record = asRecord(value);
  if (record.kind !== "project" && record.kind !== "task") {
    return inputError("scope.kind", "must be project or task");
  }
  exactKeys(record, ["kind", "id"]);
  return { kind: record.kind, id: requiredString(record, "id", 256) };
}

/** Parse and validate input from a CLI, IPC message, or other untyped caller. */
export function parseCommanderCommand(value: unknown): CommanderCommand {
  const record = asRecord(value);
  const type = requiredString(record, "type", 64);
  switch (type) {
    case "help":
      exactKeys(record, ["type", "topic"]);
      return { type, topic: optionalString(record, "topic", 100) };
    case "projects.list":
    case "providers.list":
      exactKeys(record, ["type"]);
      return { type };
    case "projects.create":
      exactKeys(record, ["type", "rootPath", "name", "objective", "githubRepo", "pstackEnabled"]);
      return {
        type,
        pstackEnabled:
          record.pstackEnabled === undefined ? false : requiredBoolean(record, "pstackEnabled"),
        rootPath: requiredString(record, "rootPath", 4096),
        githubRepo:
          record.githubRepo === undefined ? undefined : parseGitHubRepo(record.githubRepo),
        name: optionalString(record, "name", 256),
        objective: optionalText(record, "objective", 20_000),
      };
    case "projects.issues":
    case "projects.get":
      exactKeys(record, ["type", "projectId"]);
      return { type, projectId: requiredString(record, "projectId", 256) };
    case "projects.repositories":
      exactKeys(record, ["type"]);
      return { type };
    case "projects.clone":
      exactKeys(record, ["type", "githubRepo", "rootPath"]);
      return {
        type,
        githubRepo: parseGitHubRepo(record.githubRepo),
        rootPath: requiredString(record, "rootPath", 4096),
      };
    case "projects.inspect":
      exactKeys(record, ["type", "rootPath"]);
      return { type, rootPath: requiredString(record, "rootPath", 4096) };
    case "projects.doctor":
      exactKeys(record, ["type", "projectId"]);
      return { type, projectId: requiredString(record, "projectId", 256) };
    case "projects.delete":
      exactKeys(record, ["type", "projectId"]);
      return { type, projectId: requiredString(record, "projectId", 256) };
    case "projects.update": {
      exactKeys(record, [
        "type",
        "projectId",
        "name",
        "objective",
        "githubRepo",
        "rootPath",
        "pstackEnabled",
      ]);
      const name = optionalString(record, "name", 256);
      const objective = optionalText(record, "objective", 20_000);
      const rootPath =
        record.rootPath === undefined ? undefined : requiredString(record, "rootPath", 4096);
      const pstackEnabled =
        record.pstackEnabled === undefined ? undefined : requiredBoolean(record, "pstackEnabled");
      const githubRepo =
        record.githubRepo === undefined || record.githubRepo === ""
          ? record.githubRepo
          : parseGitHubRepo(record.githubRepo);
      if (
        name === undefined &&
        objective === undefined &&
        githubRepo === undefined &&
        rootPath === undefined &&
        pstackEnabled === undefined
      ) {
        return inputError("update", "must include a project setting");
      }
      return {
        type,
        projectId: requiredString(record, "projectId", 256),
        name,
        objective,
        githubRepo,
        rootPath,
        pstackEnabled,
      };
    }
    case "tasks.list":
      exactKeys(record, ["type", "projectId", "status", "archived", "unreadOnly"]);
      return {
        type,
        projectId: requiredString(record, "projectId", 256),
        status: status(record),
        ...(record.archived === undefined ? {} : { archived: requiredBoolean(record, "archived") }),
        ...(record.unreadOnly === undefined
          ? {}
          : { unreadOnly: requiredBoolean(record, "unreadOnly") }),
      };
    case "tasks.create":
      exactKeys(record, [
        "type",
        "projectId",
        "title",
        "objective",
        "finishCondition",
        "permissionProfile",
        "pinnedInstruction",
        "pinnedPath",
        "kind",
      ]);
      return {
        type,
        projectId: requiredString(record, "projectId", 256),
        title: requiredString(record, "title", 1000),
        objective: optionalText(record, "objective", 20_000),
        finishCondition: optionalText(record, "finishCondition", 10_000),
        permissionProfile: optionalPermissionProfile(record),
        pinnedInstruction: optionalText(record, "pinnedInstruction", 8000),
        pinnedPath: optionalNullableString(record, "pinnedPath", 4096),
        kind: optionalTaskKind(record),
      };
    case "tasks.get":
    case "tasks.overview":
    case "tasks.usage":
      exactKeys(record, ["type", "taskId"]);
      return { type, taskId: requiredString(record, "taskId", 256) };
    case "tasks.archive":
      exactKeys(record, ["type", "taskId", "archived"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        archived: requiredBoolean(record, "archived"),
      };
    case "tasks.delete":
      exactKeys(record, ["type", "taskId"]);
      return { type, taskId: requiredString(record, "taskId", 256) };
    case "tasks.diff": {
      exactKeys(record, ["type", "taskId", "path"]);
      const path = requiredString(record, "path", 4096);
      if (
        path.includes("\0") ||
        /^[A-Za-z]:|\\/u.test(path) ||
        path.split("/").some((part) => !part || part === "." || part === "..")
      ) {
        inputError("path", "must be a relative file path within the task workspace");
      }
      return { type, taskId: requiredString(record, "taskId", 256), path };
    }
    case "tasks.update": {
      exactKeys(record, [
        "type",
        "taskId",
        "title",
        "objective",
        "finishCondition",
        "status",
        "permissionProfile",
        "pinnedInstruction",
        "pinnedPath",
        "unread",
      ]);
      const title = optionalString(record, "title", 1000);
      const objective = optionalText(record, "objective", 20_000);
      const finishCondition = optionalText(record, "finishCondition", 10_000);
      const taskStatus = status(record);
      const permissionProfile = optionalPermissionProfile(record);
      const pinnedInstruction = optionalText(record, "pinnedInstruction", 8000);
      const pinnedPath = optionalNullableString(record, "pinnedPath", 4096);
      const unread = optionalBoolean(record, "unread");
      if (
        title === undefined &&
        objective === undefined &&
        finishCondition === undefined &&
        taskStatus === undefined &&
        permissionProfile === undefined &&
        pinnedInstruction === undefined &&
        pinnedPath === undefined &&
        unread === undefined
      ) {
        return inputError(
          "update",
          "must include title, objective, finishCondition, status, permissionProfile, pinnedInstruction, or pinnedPath",
        );
      }
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        title,
        objective,
        finishCondition,
        status: taskStatus,
        permissionProfile,
        pinnedInstruction,
        pinnedPath,
        unread,
      };
    }
    case "tasks.worktree.create":
      exactKeys(record, ["type", "taskId", "baseBranch"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        baseBranch: optionalString(record, "baseBranch", 128),
      };
    case "tasks.worktree.status":
      exactKeys(record, ["type", "taskId"]);
      return { type, taskId: requiredString(record, "taskId", 256) };
    case "tasks.worktree.remove":
      exactKeys(record, ["type", "taskId", "dryRun"]);
      if (record.dryRun !== undefined && typeof record.dryRun !== "boolean") {
        inputError("dryRun", "must be boolean");
      }
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        ...(record.dryRun === true ? { dryRun: true } : {}),
      };
    case "history.get":
      exactKeys(record, ["type", "taskId", "afterOrdinal", "limit"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        afterOrdinal: optionalCount(record, "afterOrdinal", Number.MAX_SAFE_INTEGER),
        limit: optionalLimit(record, "limit"),
      };
    case "history.search":
      exactKeys(record, ["type", "projectId", "query", "limit"]);
      return {
        type,
        projectId: requiredString(record, "projectId", 256),
        query: requiredString(record, "query", 2000),
        limit: optionalLimit(record, "limit"),
      };
    case "events.get":
      exactKeys(record, ["type", "taskId", "afterSequence", "requestId", "limit"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        afterSequence: optionalCount(record, "afterSequence", Number.MAX_SAFE_INTEGER),
        requestId: optionalString(record, "requestId", 256),
        limit: optionalLimit(record, "limit"),
      };
    case "summaries.get":
    case "summaries.refresh":
      exactKeys(record, ["type", "scope"]);
      return { type, scope: summaryScope(record.scope) };
    case "handoffs.prepare":
      exactKeys(record, ["type", "taskId", "currentRequest", "maxChars"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        currentRequest: requiredString(record, "currentRequest", 20_000),
        maxChars: optionalCount(record, "maxChars", 100_000),
      };
    case "recall.prepare": {
      exactKeys(record, ["type", "taskId", "scope", "days", "query", "maxChars"]);
      const scopeRaw = record.scope;
      if (scopeRaw !== undefined && scopeRaw !== "task" && scopeRaw !== "project") {
        return inputError("scope", "must be task or project");
      }
      const days = optionalCount(record, "days", 3650);
      if (days === 0) return inputError("days", "must be at least 1");
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        ...(scopeRaw ? { scope: scopeRaw } : {}),
        ...(days !== undefined ? { days } : {}),
        query: optionalString(record, "query", 2000),
        maxChars: optionalCount(record, "maxChars", 32_000),
      };
    }
    case "providers.usage":
      exactKeys(record, ["type", "provider", "refresh", "cacheOnly"]);
      if (record.cacheOnly !== undefined && typeof record.cacheOnly !== "boolean")
        inputError("cacheOnly", "must be boolean");
      if (record.cacheOnly && record.refresh) inputError("cacheOnly", "cannot force a refresh");
      if (record.refresh !== undefined && typeof record.refresh !== "boolean")
        inputError("refresh", "must be boolean");
      return {
        type,
        provider: provider(record),
        ...(record.cacheOnly === true ? { cacheOnly: true } : {}),
        ...(record.refresh === true ? { refresh: true } : {}),
      };
    case "providers.probe":
      exactKeys(record, ["type", "provider"]);
      return { type, provider: provider(record) };
    case "providers.configure":
      exactKeys(record, ["type", "provider", "executable"]);
      return {
        type,
        provider: provider(record),
        executable: optionalNullableString(record, "executable", 4096),
      };
    case "turns.start":
      exactKeys(record, [
        "type",
        "taskId",
        "provider",
        "model",
        "reasoningEffort",
        "prompt",
        "displayPrompt",
        "githubIssue",
        "recallHandoffId",
      ]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        provider: provider(record),
        model: optionalString(record, "model", 256),
        reasoningEffort: optionalReasoningEffort(record),
        prompt: requiredString(record, "prompt", 200_000),
        displayPrompt: optionalText(record, "displayPrompt", 200_000),
        githubIssue:
          record.githubIssue === undefined
            ? undefined
            : parseCommanderMessageIssue(record.githubIssue),
        recallHandoffId: optionalString(record, "recallHandoffId", 256),
      };
    case "turns.continue":
      exactKeys(record, [
        "type",
        "taskId",
        "provider",
        "model",
        "reasoningEffort",
        "prompt",
        "recallHandoffId",
      ]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        provider: provider(record),
        model: optionalString(record, "model", 256),
        reasoningEffort: optionalReasoningEffort(record),
        prompt: optionalString(record, "prompt", 200_000),
        recallHandoffId: optionalString(record, "recallHandoffId", 256),
      };
    case "turns.resume":
      exactKeys(record, [
        "type",
        "taskId",
        "sourceTurnId",
        "provider",
        "model",
        "reasoningEffort",
        "prompt",
      ]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        sourceTurnId: requiredString(record, "sourceTurnId", 256),
        provider: provider(record),
        model: optionalString(record, "model", 256),
        reasoningEffort: optionalReasoningEffort(record),
        prompt: requiredString(record, "prompt", 200_000),
      };
    case "turns.handoff":
      exactKeys(record, ["type", "sourceTurnId", "provider", "model", "reasoningEffort", "prompt"]);
      return {
        type,
        sourceTurnId: requiredString(record, "sourceTurnId", 256),
        provider: provider(record),
        model: optionalString(record, "model", 256),
        reasoningEffort: optionalReasoningEffort(record),
        prompt: requiredString(record, "prompt", 20_000),
      };
    case "turns.stop":
      exactKeys(record, ["type", "turnId"]);
      return { type, turnId: requiredString(record, "turnId", 256) };
    case "approvals.list":
      exactKeys(record, ["type", "taskId"]);
      return { type, taskId: optionalString(record, "taskId", 256) };
    case "approvals.answer": {
      exactKeys(record, ["type", "approvalId", "answer"]);
      const answer = commanderApprovalAnswers.find((value) => value === record.answer);
      if (!answer) return inputError("answer", "is not supported");
      return { type, approvalId: requiredString(record, "approvalId", 256), answer };
    }
    case "turns.reconcile": {
      exactKeys(record, ["type", "turnId", "resolution", "evidence"]);
      const resolution = requiredString(record, "resolution", 32);
      if (
        resolution !== "not-delivered" &&
        resolution !== "delivered" &&
        !["completed", "failed", "cancelled"].includes(resolution)
      ) {
        return inputError("resolution", "is not supported");
      }
      return {
        type,
        turnId: requiredString(record, "turnId", 256),
        resolution: resolution as CommanderReconciliationResolution,
        evidence: requiredString(record, "evidence", 4000),
      };
    }
    case "workflows.plan": {
      exactKeys(record, [
        "githubIssue",
        "type",
        "projectId",
        "title",
        "objective",
        "displayPrompt",
        "kind",
        "tier",
        "planners",
        "pstack",
        "useWorktrees",
        "pinnedInstruction",
        "finishCondition",
      ]);
      return {
        type,
        projectId: requiredString(record, "projectId", 256),
        title: requiredString(record, "title", 1000),
        objective: requiredText(record, "objective", 20_000),
        displayPrompt: optionalText(record, "displayPrompt", 200_000),
        githubIssue:
          record.githubIssue === undefined ? undefined : parseGitHubIssueRef(record.githubIssue),
        kind: workflowKind(record),
        tier: workflowTier(record),
        planners: routes(record, "planners", 1, 3),
        pstack: requiredBoolean(record, "pstack"),
        useWorktrees: requiredBoolean(record, "useWorktrees"),
        pinnedInstruction: optionalText(record, "pinnedInstruction", 8000),
        finishCondition: optionalText(record, "finishCondition", 10_000),
      };
    }
    case "workflows.implement": {
      exactKeys(record, [
        "type",
        "taskId",
        "planTurnId",
        "implementer",
        "allowWorkspaceWrite",
        "fallbacks",
      ]);
      if (record.allowWorkspaceWrite !== true) {
        return inputError("allowWorkspaceWrite", "must be true for workflow implementation");
      }
      const implementer = route(record.implementer);
      const fallbacks = routes(record, "fallbacks", 0, 2);
      const providers = new Set([
        implementer.provider,
        ...fallbacks.map((entry) => entry.provider),
      ]);
      if (providers.size !== fallbacks.length + 1) {
        return inputError("fallbacks", "must not duplicate the implementer or another fallback");
      }
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        planTurnId: requiredString(record, "planTurnId", 256),
        implementer,
        allowWorkspaceWrite: true,
        fallbacks,
      };
    }
    case "workflows.verify":
      exactKeys(record, ["type", "taskId", "verifier"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        verifier: route(record.verifier),
      };
    case "workflows.synthesize":
      exactKeys(record, ["type", "taskId", "judge"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        judge: route(record.judge),
      };
    case "panels.run": {
      exactKeys(record, [
        "type",
        "projectId",
        "prompt",
        "providers",
        "judgeProvider",
        "judgeModel",
        "useWorktrees",
        "baseBranch",
      ]);
      const judge = requiredString(record, "judgeProvider", 32);
      if (!providerSet.has(judge)) {
        return inputError("judgeProvider", "must be codex, claude, or antigravity");
      }
      if (record.useWorktrees !== undefined && typeof record.useWorktrees !== "boolean") {
        inputError("useWorktrees", "must be boolean");
      }
      return {
        type,
        projectId: requiredString(record, "projectId", 256),
        prompt: requiredString(record, "prompt", 50_000),
        providers: providerList(record, "providers"),
        judgeProvider: judge as CommanderProvider,
        judgeModel: optionalString(record, "judgeModel", 256),
        ...(record.useWorktrees === true ? { useWorktrees: true } : {}),
        baseBranch: optionalString(record, "baseBranch", 128),
      };
    }
    case "panels.get":
      exactKeys(record, ["type", "panelId"]);
      return { type, panelId: requiredString(record, "panelId", 256) };
    case "panels.list":
      exactKeys(record, ["type", "projectId"]);
      return { type, projectId: requiredString(record, "projectId", 256) };
    case "artifacts.list":
      exactKeys(record, ["type", "taskId", "turnId"]);
      return {
        type,
        taskId: requiredString(record, "taskId", 256),
        turnId: optionalString(record, "turnId", 256),
      };
    case "decisions.get":
      exactKeys(record, ["type", "taskId"]);
      return { type, taskId: requiredString(record, "taskId", 256) };
    default:
      return inputError("type", "is not a supported Commander command");
  }
}
