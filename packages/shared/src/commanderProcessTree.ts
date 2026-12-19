import type { ChildProcess } from "node:child_process";
import { resolveWindowsSystemExecutable } from "./platformEnvironment.ts";
import { spawnProcessSync } from "./processRuntime.ts";

export interface OwnedProcessTreeTermination {
  readonly signalSent: boolean;
  readonly treeExited: boolean;
  readonly escalated: boolean;
}

export interface OwnedProcessTreeTerminationOptions {
  readonly platform?: NodeJS.Platform;
  readonly termGraceMs?: number;
  readonly killWaitMs?: number;
  readonly pollMs?: number;
}

export type ProcessPresence = "alive" | "dead" | "unknown";

export function inspectProcess(
  pid: number,
  probe: (pid: number) => void = (targetPid) => globalThis.process.kill(targetPid, 0),
): ProcessPresence {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff) return "unknown";
  try {
    probe(pid);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

function processGroupExists(processGroupId: number): boolean | null {
  try {
    globalThis.process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    return null;
  }
}

async function waitForProcessGroupExit(
  processGroupId: number,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const exists = processGroupExists(processGroupId);
    if (exists === false) return true;
    if (exists === null) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return processGroupExists(processGroupId) === false;
}

function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals): boolean {
  try {
    globalThis.process.kill(-processGroupId, signal);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (closed: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("close", onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once("close", onClose);
  });
}

/**
 * Stops only a process created with an owned process group. On Windows,
 * taskkill's /T targets the child tree; on POSIX, the detached group is signaled.
 * `treeExited` is true only after the platform reports no owned process remains.
 */
export async function terminateOwnedProcessTree(
  child: ChildProcess,
  options: OwnedProcessTreeTerminationOptions = {},
): Promise<OwnedProcessTreeTermination> {
  const pid = child.pid;
  if (
    !Number.isSafeInteger(pid) ||
    pid === undefined ||
    pid <= 1 ||
    pid === process.pid ||
    child.exitCode !== null ||
    child.signalCode !== null
  ) {
    return { signalSent: false, treeExited: false, escalated: false };
  }

  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    try {
      const closeObserved = waitForChildClose(child, 3_000);
      const result = spawnProcessSync(
        resolveWindowsSystemExecutable(["System32", "taskkill.exe"]),
        ["/PID", String(pid), "/T", "/F"],
        { encoding: "utf8", timeout: 3_000, maxBuffer: 16_384, platform },
      );
      const signalSent = result.error === undefined && result.status === 0;
      const treeExited = signalSent && (await closeObserved);
      return { signalSent, treeExited, escalated: true };
    } catch {
      return { signalSent: false, treeExited: false, escalated: true };
    }
  }

  const termGraceMs = options.termGraceMs ?? 750;
  const killWaitMs = options.killWaitMs ?? 1_000;
  const pollMs = options.pollMs ?? 25;
  const closeObserved = waitForChildClose(child, termGraceMs + killWaitMs + 500);
  const termSent = signalProcessGroup(pid, "SIGTERM");
  if (!termSent) return { signalSent: false, treeExited: false, escalated: false };
  if (await waitForProcessGroupExit(pid, termGraceMs, pollMs)) {
    const closed = await closeObserved;
    return { signalSent: true, treeExited: closed, escalated: false };
  }

  const killSent = signalProcessGroup(pid, "SIGKILL");
  const groupExited = killSent && (await waitForProcessGroupExit(pid, killWaitMs, pollMs));
  const treeExited = groupExited && (await closeObserved);
  return { signalSent: killSent, treeExited, escalated: true };
}
