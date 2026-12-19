import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { resolveProviderExecutable } from "../../../packages/shared/src/executable.ts";
import {
  didProcessFailToSpawn,
  spawnProcess,
} from "../../../packages/shared/src/processRuntime.ts";
import type { CommanderWorktreeStatus } from "../../../packages/contracts/src/commander.ts";

const SAFE_BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/u;

export interface GitCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stdoutTruncated?: boolean;
  readonly stderr: string;
  readonly error?: Error;
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 15_000,
  env?: NodeJS.ProcessEnv,
): Promise<GitCommandResult> {
  const gitExecutable = resolveProviderExecutable("git", { cwd });
  if (!gitExecutable) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("git executable was not found on PATH."),
    };
  }
  const child = spawnProcess(gitExecutable, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    ownProcessGroup: false,
    requireExecutable: true,
  });
  let stdout = "";
  let stdoutTruncated = false;
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length + chunk.length > 65_536) stdoutTruncated = true;
    if (stdout.length < 65_536) stdout += chunk.slice(0, 65_536 - stdout.length);
  });
  child.stderr?.on("data", (chunk: string) => {
    if (stderr.length < 65_536) stderr += chunk.slice(0, 65_536 - stderr.length);
  });
  return await new Promise<GitCommandResult>((resolveResult) => {
    let settled = false;
    const finish = (result: GitCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish({ status: null, stdout, stderr, error: new Error("git command timed out.") });
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => finish({ status: null, stdout, stderr, error }));
    child.once("close", (code) => {
      if (didProcessFailToSpawn(child)) {
        finish({ status: null, stdout, stderr, error: new Error("git failed to start.") });
        return;
      }
      finish({ status: code, stdout, stderr, stdoutTruncated });
    });
  });
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  return cleaned.length > 0 ? cleaned.slice(0, 80) : "item";
}

function isInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function worktreePathForTask(
  commanderHome: string,
  projectId: string,
  taskId: string,
  projectRoot: string,
): string {
  const worktreesRoot = resolve(commanderHome, "worktrees");
  const target = resolve(worktreesRoot, safeSegment(projectId), safeSegment(taskId));
  if (!isInside(worktreesRoot, target)) {
    throw new Error("Computed worktree path escaped Commander worktrees root.");
  }
  if (isInside(projectRoot, target)) {
    throw new Error(
      "Worktree path must live outside the project root. Set VIBEINATOR_HOME outside the repository.",
    );
  }
  return target;
}

export function worktreeBranchForTask(taskId: string): string {
  return `commander/${safeSegment(taskId)}`;
}

export function validateBranchRef(branch: string): string {
  const trimmed = branch.trim();
  if (
    !SAFE_BRANCH_PATTERN.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    trimmed.endsWith(".lock")
  ) {
    throw new TypeError("Invalid git branch name.");
  }
  return trimmed;
}

export async function isGitRepository(rootPath: string): Promise<boolean> {
  if (!existsSync(rootPath)) return false;
  const result = await runGit(rootPath, ["rev-parse", "--is-inside-work-tree"]);
  return result.status === 0 && result.stdout.trim() === "true";
}

export async function currentGitBranch(rootPath: string): Promise<string | null> {
  const result = await runGit(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (result.status !== 0) return null;
  const name = result.stdout.trim();
  return name.length > 0 ? name : null;
}

export async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  if (!existsSync(worktreePath)) return false;
  const result = await runGit(worktreePath, ["status", "--porcelain"]);
  if (result.status !== 0) return true;
  return result.stdout.trim().length > 0;
}

export async function inspectTaskWorktree(input: {
  taskId: string;
  projectRoot: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  worktreeBase: string | null;
}): Promise<CommanderWorktreeStatus> {
  const active = input.worktreePath !== null;
  const exists = active && existsSync(input.worktreePath!);
  const dirty = exists ? await isWorktreeDirty(input.worktreePath!) : false;
  const head = exists
    ? (await runGit(input.worktreePath!, ["rev-parse", "--short", "HEAD"])).stdout.trim() || null
    : null;
  return {
    taskId: input.taskId,
    active,
    exists,
    worktreePath: input.worktreePath,
    branch: input.worktreeBranch,
    baseBranch: input.worktreeBase,
    dirty,
    head,
  };
}

export async function createTaskWorktree(input: {
  commanderHome: string;
  projectId: string;
  taskId: string;
  projectRoot: string;
  existingPath: string | null;
  existingBranch: string | null;
  existingBase: string | null;
  baseBranch?: string;
}): Promise<CommanderWorktreeStatus> {
  if (!(await isGitRepository(input.projectRoot))) {
    throw new Error("Project root is not a git repository.");
  }
  const targetPath =
    input.existingPath ??
    worktreePathForTask(input.commanderHome, input.projectId, input.taskId, input.projectRoot);
  const branch = input.existingBranch ?? worktreeBranchForTask(input.taskId);
  const baseBranch = input.baseBranch
    ? validateBranchRef(input.baseBranch)
    : (input.existingBase ?? (await currentGitBranch(input.projectRoot)) ?? "HEAD");

  if (existsSync(targetPath)) {
    const existingGit = await isGitRepository(targetPath);
    if (!existingGit) {
      throw new Error("Target worktree path already exists and is not a git worktree.");
    }
    return await inspectTaskWorktree({
      taskId: input.taskId,
      projectRoot: input.projectRoot,
      worktreePath: targetPath,
      worktreeBranch: branch,
      worktreeBase: baseBranch,
    });
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const branchExists =
    (await runGit(input.projectRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]))
      .status === 0;
  const addArgs = branchExists
    ? ["worktree", "add", targetPath, branch]
    : ["worktree", "add", "-b", branch, targetPath, baseBranch];
  const added = await runGit(input.projectRoot, addArgs);
  if (added.status !== 0) {
    throw new Error(
      added.stderr.trim() || added.error?.message || "Failed to create git worktree.",
    );
  }
  return await inspectTaskWorktree({
    taskId: input.taskId,
    projectRoot: input.projectRoot,
    worktreePath: targetPath,
    worktreeBranch: branch,
    worktreeBase: baseBranch,
  });
}

export async function removeTaskWorktree(input: {
  taskId: string;
  projectRoot: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  worktreeBase: string | null;
  dryRun?: boolean;
}): Promise<{
  status: CommanderWorktreeStatus;
  removed: boolean;
  dryRun: boolean;
  message: string;
}> {
  const inspected = await inspectTaskWorktree(input);
  if (!inspected.active || !inspected.worktreePath) {
    return {
      status: inspected,
      removed: false,
      dryRun: Boolean(input.dryRun),
      message: "Task has no worktree to remove.",
    };
  }
  if (!inspected.exists) {
    if (input.dryRun) {
      return {
        status: inspected,
        removed: false,
        dryRun: true,
        message: "Dry run: worktree directory is already absent; metadata would be cleared.",
      };
    }
    await runGit(input.projectRoot, ["worktree", "prune"]);
    return {
      status: {
        ...inspected,
        active: false,
        exists: false,
        worktreePath: null,
        branch: null,
        baseBranch: null,
        dirty: false,
        head: null,
      },
      removed: true,
      dryRun: false,
      message: "Pruned missing worktree metadata.",
    };
  }
  if (inspected.dirty) {
    throw new Error(
      "Refusing to remove dirty worktree with uncommitted or untracked changes. Commit, stash, or discard changes first.",
    );
  }
  if (input.dryRun) {
    return {
      status: inspected,
      removed: false,
      dryRun: true,
      message: `Dry run: worktree at ${inspected.worktreePath} is clean and can be removed.`,
    };
  }
  const removed = await runGit(input.projectRoot, ["worktree", "remove", inspected.worktreePath]);
  if (removed.status !== 0) {
    throw new Error(
      removed.stderr.trim() || removed.error?.message || "Failed to remove git worktree.",
    );
  }
  return {
    status: {
      taskId: input.taskId,
      active: false,
      exists: false,
      worktreePath: null,
      branch: null,
      baseBranch: null,
      dirty: false,
      head: null,
    },
    removed: true,
    dryRun: false,
    message: `Removed worktree at ${inspected.worktreePath}.`,
  };
}
