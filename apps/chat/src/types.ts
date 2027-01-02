import type { createStream } from "./liveStream.ts";
import type { ModelChoice, TurnRoute } from "./route.ts";
import type { ProviderReasoningEffort } from "../../../packages/contracts/src/providerCli.ts";
import type {
  CommanderApproval,
  CommanderApprovalAnswer,
  CommanderResult,
  CommanderCommand,
  CommanderValue,
  CommanderTask,
  CommanderTaskUsage,
  CommanderTurn,
  CommanderMessage,
  CommanderMessageIssue,
  CommanderWorkflow,
  CommanderProvider,
  CommanderRoute,
  CommanderProviderStatus,
  CommanderProviderUsage,
  CommanderProject,
  CommanderEvent,
} from "../../../packages/contracts/src/commander.ts";
export type StartThreadDisplay = {
  displayPrompt?: string;
  githubIssue?: CommanderMessageIssue;
};
export type Snapshot = {
  task: CommanderTask;
  turns: readonly CommanderTurn[];
  messages: readonly CommanderMessage[];
  workflow: CommanderWorkflow | null;
  tokens: string;
  tokenUsage: CommanderTaskUsage | null;
};
export type Workspace = {
  projects: readonly CommanderProject[];
  project: CommanderProject | null;
  tasks: readonly CommanderTask[];
  archivedOnly: boolean;
  current: Snapshot | null;
  /** What the open thread's next message is sent with, or the choice for a new one. */
  route: ModelChoice;
  setRoute: (route: ModelChoice) => void;
  setProvider: (p: CommanderProvider) => void;
  /** The turns the shown operation has started, by ID. */
  liveTurns: ReadonlyMap<string, TurnRoute>;
  providers: ReadonlyMap<CommanderProvider, CommanderProviderStatus>;
  refreshProviders: () => Promise<void>;
  usage: ReadonlyMap<CommanderProvider, CommanderProviderUsage>;
  loadUsage: (provider: CommanderProvider, refresh?: boolean) => Promise<CommanderProviderUsage>;
  selectProject: (id: string) => Promise<void>;
  selectTask: (id: string) => Promise<void>;
  openArchivedTask: (id: string) => Promise<boolean>;
  refresh: () => Promise<void>;
  setupPstack: (projectId: string) => Promise<void>;
  startThread: (
    task: Omit<Extract<CommanderCommand, { type: "tasks.create" }>, "type">,
    route: CommanderRoute & { reasoningEffort?: ProviderReasoningEffort },
    prompt: string,
    worktree?: boolean,
    display?: StartThreadDisplay,
  ) => Promise<void>;
  run: (command: CommanderCommand) => Promise<CommanderValue>;
  stop: () => void;
  /** Pending requests in every thread, and the full list for the open one. */
  approvals: readonly CommanderApproval[];
  answerApproval: (id: string, answer: CommanderApprovalAnswer) => Promise<void>;
  busy: boolean;
  runningTasks: ReadonlyMap<string, CommanderTask>;
  unreadTasks: ReadonlyMap<string, CommanderTask>;
  canSend: boolean;
  navigationLocked: boolean;
  drafts: Map<string, string>;
  stream: ReturnType<typeof createStream> | null;
  active: CommanderCommand | null;
  events: readonly CommanderEvent[];
  error: string;
  notify: (message: string) => void;
};
export const providerNames = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
} as const;
export const providerIds = ["codex", "claude", "antigravity"] as const;
export async function dispatch(
  command: CommanderCommand,
  requestId: string = crypto.randomUUID(),
): Promise<CommanderValue> {
  const result = await window.commander.dispatch(requestId, command);
  if (!result.ok) throw new Error(result.error.message, { cause: result.error.code });
  return result.value;
}

declare global {
  interface Window {
    commander: {
      dispatch(requestId: string, command: CommanderCommand): Promise<CommanderResult>;
      cancel(requestId: string): Promise<boolean>;
      openFolder(folder: string): Promise<string>;
      chooseFolder(defaultPath?: string): Promise<string | null>;
      setTitleBarTheme(dark: boolean): Promise<void>;
      onEvent(listener: (event: CommanderEvent) => void): () => void;
    };
  }
}
