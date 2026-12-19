import type {
  CommanderResult,
  CommanderCommand,
  CommanderValue,
  CommanderTask,
  CommanderTurn,
  CommanderMessage,
  CommanderWorkflow,
  CommanderProvider,
  CommanderProviderStatus,
  CommanderProviderUsage,
  CommanderProject,
  CommanderEvent,
} from "../../../packages/contracts/src/commander.ts";
export type Snapshot = {
  task: CommanderTask;
  turns: readonly CommanderTurn[];
  messages: readonly CommanderMessage[];
  workflow: CommanderWorkflow | null;
  tokens: string;
};
export type Workspace = {
  projects: readonly CommanderProject[];
  project: CommanderProject | null;
  tasks: readonly CommanderTask[];
  current: Snapshot | null;
  provider: CommanderProvider;
  setProvider: (p: CommanderProvider) => void;
  model: string;
  setModel: (s: string) => void;
  providers: ReadonlyMap<CommanderProvider, CommanderProviderStatus>;
  refreshProviders: () => Promise<void>;
  usage: ReadonlyMap<CommanderProvider, CommanderProviderUsage>;
  loadUsage: (provider: CommanderProvider, refresh?: boolean) => Promise<CommanderProviderUsage>;
  selectProject: (id: string) => Promise<void>;
  selectTask: (id: string) => Promise<void>;
  refresh: () => Promise<void>;
  run: (command: CommanderCommand) => Promise<CommanderValue>;
  stop: () => void;
  busy: boolean;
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
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

declare global {
  interface Window {
    commander: {
      dispatch(requestId: string, command: CommanderCommand): Promise<CommanderResult>;
      cancel(requestId: string): Promise<boolean>;
      onEvent(listener: (event: CommanderEvent) => void): () => void;
    };
  }
}
