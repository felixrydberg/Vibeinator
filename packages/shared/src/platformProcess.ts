import { statSync } from "node:fs";
import { win32 } from "node:path";

import { hasPathSeparator, resolveExecutable } from "./executable.ts";
import { resolveWindowsPowerShellExecutable } from "./platformEnvironment.ts";
import {
  parseWindowsWslUncPath,
  prepareWindowsSafeProcess,
  type WindowsSafeProcessCommand,
} from "./windowsProcess.ts";

export type ProcessExecutionBackend = "native" | "wsl";

export interface ProcessLaunchInput {
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Preserve a launched GUI application's window on Windows. */
  readonly showWindow?: boolean;
  /** Fail before spawn when the native executable or the working directory is missing. */
  readonly requireExecutable?: boolean;
}

export interface ProcessLaunchPlan extends WindowsSafeProcessCommand {
  readonly requestedCommand: string;
  readonly resolvedCommand: string;
  readonly executionBackend: ProcessExecutionBackend;
}

export class ExecutableNotFoundError extends Error {
  readonly _tag = "ExecutableNotFoundError";
  readonly command: string;

  constructor(command: string) {
    super(`Command not found: ${command}`);
    this.name = "ExecutableNotFoundError";
    this.command = command;
  }
}

/**
 * Spawning into a missing cwd fails with ENOENT, which callers (and the Claude
 * Agent SDK) report as a missing executable. Name the folder instead.
 */
export class WorkingDirectoryNotFoundError extends Error {
  readonly _tag = "WorkingDirectoryNotFoundError";
  readonly cwd: string;

  constructor(cwd: string) {
    super(`Working directory not found: ${cwd}`);
    this.name = "WorkingDirectoryNotFoundError";
    this.cwd = cwd;
  }
}

function isMissingDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() !== true;
  } catch (error) {
    // Leave other stat failures (for example EACCES) to the spawn itself.
    return (error as NodeJS.ErrnoException).code === "ENOTDIR";
  }
}

const WINDOWS_COMMAND_NOT_FOUND_EXIT_CODE = 9009;
const WINDOWS_COMMAND_NOT_FOUND_PATTERN = /is not recognized as an internal or external command/iu;

/**
 * True when a finished process reported "command not found" through its exit
 * rather than a spawn error. cmd.exe does this for a `.cmd` shim whose target
 * is missing, so a batch-wrapped launch can only be diagnosed after exit.
 */
export function isCommandNotFoundExit(input: {
  readonly code: number | null;
  readonly stderr: string;
  readonly platform?: NodeJS.Platform;
}): boolean {
  if ((input.platform ?? process.platform) !== "win32") return false;
  if (input.code === WINDOWS_COMMAND_NOT_FOUND_EXIT_CODE) return true;
  return WINDOWS_COMMAND_NOT_FOUND_PATTERN.test(input.stderr);
}

function explicitPowerShellScript(
  command: string,
  platform: NodeJS.Platform,
  cwd: string | undefined,
): string | null {
  if (platform !== "win32" || !hasPathSeparator(command) || !/\.ps1$/iu.test(command)) {
    return null;
  }
  const scriptPath = win32.isAbsolute(command)
    ? command
    : win32.resolve(cwd ?? process.cwd(), command);
  try {
    return statSync(scriptPath).isFile() ? command : null;
  } catch {
    return null;
  }
}

function nativeExecutable(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): string | null {
  return (
    explicitPowerShellScript(command, platform, cwd) ??
    resolveExecutable(command, { platform, env, ...(cwd !== undefined ? { cwd } : {}) })
  );
}

/**
 * Converts one logical command into the exact executable/argv pair the host
 * runtime must use. Application and provider code must not reproduce the
 * Windows `.cmd`, `cmd.exe`, PATHEXT, or WSL rules represented here.
 */
export function prepareProcess(
  command: string,
  args: ReadonlyArray<string>,
  input: ProcessLaunchInput = {},
): ProcessLaunchPlan {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const wslWorkspace = platform === "win32" && input.cwd ? parseWindowsWslUncPath(input.cwd) : null;

  if (wslWorkspace) {
    const prepared = prepareWindowsSafeProcess(command, args, {
      platform,
      cwd: input.cwd,
      env,
      showWindow: input.showWindow,
    });
    return {
      ...prepared,
      requestedCommand: command,
      resolvedCommand: command,
      executionBackend: "wsl",
    };
  }

  // Checked first: a qualified relative command resolves against this cwd.
  if (input.requireExecutable && input.cwd !== undefined && isMissingDirectory(input.cwd)) {
    throw new WorkingDirectoryNotFoundError(input.cwd);
  }
  const resolved = nativeExecutable(command, platform, env, input.cwd);
  if (input.requireExecutable && resolved === null) {
    throw new ExecutableNotFoundError(command);
  }
  const resolvedCommand = resolved ?? command;

  if (platform !== "win32") {
    return {
      command: resolvedCommand,
      args: [...args],
      shell: false,
      requestedCommand: command,
      resolvedCommand,
      executionBackend: "native",
    };
  }

  if (/\.ps1$/iu.test(resolvedCommand)) {
    return {
      command: resolveWindowsPowerShellExecutable(env),
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCommand, ...args],
      shell: false,
      ...(input.showWindow ? {} : { windowsHide: true }),
      requestedCommand: command,
      resolvedCommand,
      executionBackend: "native",
    };
  }

  const prepared = prepareWindowsSafeProcess(resolvedCommand, args, {
    platform,
    cwd: input.cwd,
    env,
    showWindow: input.showWindow,
  });
  return {
    ...prepared,
    requestedCommand: command,
    resolvedCommand,
    executionBackend: "native",
  };
}
