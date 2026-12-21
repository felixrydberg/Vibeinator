import {
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnSyncOptionsWithBufferEncoding,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process";

import {
  prepareProcess,
  type ProcessLaunchInput,
  type ProcessLaunchPlan,
} from "./platformProcess.ts";

import { trackProcessSpawn } from "./processSpawnOutcome.ts";
export { didProcessFailToSpawn } from "./processSpawnOutcome.ts";

type ProcessPlanningOptions = Pick<
  ProcessLaunchInput,
  "platform" | "requireExecutable" | "showWindow"
>;

type ProcessGroupOptions = {
  /** Own a POSIX process group while keeping Windows launches attached for tree control. */
  readonly ownProcessGroup?: boolean;
};

export type RuntimeSpawnOptions = Omit<
  SpawnOptions,
  "shell" | "windowsHide" | "windowsVerbatimArguments"
> &
  ProcessPlanningOptions &
  ProcessGroupOptions;

export type RuntimeSpawnSyncStringOptions = Omit<
  SpawnSyncOptionsWithStringEncoding,
  "shell" | "windowsHide" | "windowsVerbatimArguments"
> &
  ProcessPlanningOptions;

export type RuntimeSpawnSyncBufferOptions = Omit<
  SpawnSyncOptionsWithBufferEncoding,
  "shell" | "windowsHide" | "windowsVerbatimArguments"
> &
  ProcessPlanningOptions;

type PipeStdio = "pipe" | readonly ["pipe", "pipe", "pipe"];
type PlanningOptions =
  | RuntimeSpawnOptions
  | RuntimeSpawnSyncStringOptions
  | RuntimeSpawnSyncBufferOptions;

function planFromOptions(
  command: string,
  args: ReadonlyArray<string>,
  options: PlanningOptions,
): ProcessLaunchPlan {
  return prepareProcess(command, args, {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(typeof options.cwd === "string" ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.requireExecutable !== undefined
      ? { requireExecutable: options.requireExecutable }
      : {}),
    ...(options.showWindow !== undefined ? { showWindow: options.showWindow } : {}),
  });
}

function runtimeOptions<T extends ProcessPlanningOptions & ProcessGroupOptions>(
  options: T,
): Omit<T, "platform" | "requireExecutable" | "ownProcessGroup" | "showWindow"> {
  const {
    platform: _platform,
    requireExecutable: _requireExecutable,
    showWindow: _showWindow,
    ownProcessGroup: _ownProcessGroup,
    ...nodeOptions
  } = options;
  return nodeOptions;
}

/** Spawn a process without exposing platform-specific Node flags to callers. */
export function spawnProcess(
  command: string,
  args: ReadonlyArray<string>,
  options?: RuntimeSpawnOptions & { readonly stdio?: PipeStdio },
): ChildProcessWithoutNullStreams;
export function spawnProcess(
  command: string,
  args: ReadonlyArray<string>,
  options: RuntimeSpawnOptions,
): ChildProcess;
export function spawnProcess(
  command: string,
  args: ReadonlyArray<string>,
  options: RuntimeSpawnOptions = {},
): ChildProcess {
  const plan = planFromOptions(command, args, options);
  return spawnPlannedProcess(plan, options);
}

/** Spawn an already planned command. Used by infrastructure that logs the plan first. */
export function spawnPlannedProcess(
  plan: ProcessLaunchPlan,
  options?: RuntimeSpawnOptions & { readonly stdio?: PipeStdio },
): ChildProcessWithoutNullStreams;
export function spawnPlannedProcess(
  plan: ProcessLaunchPlan,
  options: RuntimeSpawnOptions,
): ChildProcess;
export function spawnPlannedProcess(
  plan: ProcessLaunchPlan,
  options: RuntimeSpawnOptions = {},
): ChildProcess {
  const child = nodeSpawn(plan.command, plan.args, {
    ...runtimeOptions(options),
    ...(options.ownProcessGroup
      ? {
          detached:
            plan.executionBackend === "native" &&
            (options.platform ?? process.platform) !== "win32",
        }
      : {}),
    shell: false,
    windowsHide: plan.windowsHide,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  });
  return trackProcessSpawn(child);
}

/** Synchronous counterpart used by bounded discovery and compatibility probes. */
export function spawnProcessSync(
  command: string,
  args: ReadonlyArray<string>,
  options: RuntimeSpawnSyncStringOptions,
): SpawnSyncReturns<string>;
export function spawnProcessSync(
  command: string,
  args: ReadonlyArray<string>,
  options?: RuntimeSpawnSyncBufferOptions,
): SpawnSyncReturns<Buffer>;
export function spawnProcessSync(
  command: string,
  args: ReadonlyArray<string>,
  options: RuntimeSpawnSyncStringOptions | RuntimeSpawnSyncBufferOptions = {},
): SpawnSyncReturns<string> | SpawnSyncReturns<Buffer> {
  const plan = planFromOptions(command, args, options);
  return nodeSpawnSync(plan.command, plan.args, {
    ...runtimeOptions(options),
    shell: false,
    windowsHide: plan.windowsHide,
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  }) as SpawnSyncReturns<string> | SpawnSyncReturns<Buffer>;
}
