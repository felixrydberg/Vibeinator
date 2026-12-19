import { isAbsolute } from "node:path";
import type {
  CommanderGitDiff,
  CommanderGitSummary,
} from "../../../packages/contracts/src/commander.ts";
import { redactProviderCredentials } from "../../../packages/shared/src/providerCredentials.ts";
import { runGit } from "./worktree.ts";

const MAX_FILES = 200;
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.+)$/su;

function safePath(path: string): boolean {
  return (
    path.length <= 4096 &&
    !/[\p{Cc}\\:\uFFFD]/u.test(path) &&
    !path.split("/").some((part) => !part || part === "." || part === "..") &&
    redactProviderCredentials(path) === path
  );
}

async function repository(cwd: string) {
  const unavailable = new Error("Git changes unavailable.");
  if (!isAbsolute(cwd)) throw unavailable;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)),
  );
  env.GIT_ALLOW_PROTOCOL = "";
  env.GIT_NO_LAZY_FETCH = "1";
  const options = [
    "--no-pager",
    "--no-optional-locks",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
  ];
  async function git(args: string[], allowMissing = false) {
    const result = await runGit(cwd, [...options, ...args], 5_000, env);
    if (result.status !== 0 && !(allowMissing && result.status === 1)) throw unavailable;
    return result;
  }

  const head = await git(
    ["rev-parse", "--is-inside-work-tree", "--verify", "--quiet", "HEAD"],
    true,
  );
  if (!head.stdout.startsWith("true\n")) throw unavailable;
  const filters = await git(
    ["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"],
    true,
  );
  if (filters.stdoutTruncated) throw unavailable;
  // --no-ext-diff and --no-textconv don't disable working tree conversion drivers.
  for (const key of new Set(filters.stdout.split("\0").filter(Boolean))) {
    if (!/^filter\.[\w.-]+\.(clean|process)$/u.test(key)) throw unavailable;
    options.push("-c", key + "=", "-c", key.slice(0, key.lastIndexOf(".")) + ".required=false");
  }
  const base =
    head.status === 0
      ? head.stdout.trim().split("\n")[1]
      : (await git(["hash-object", "-t", "tree", "--stdin"])).stdout.trim();
  if (!base || !/^[a-f0-9]{40,64}$/u.test(base)) throw unavailable;

  function diff(path?: string) {
    return git([
      "diff",
      "--relative",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--ignore-submodules=all",
      "--numstat",
      "-z",
      ...(path ? ["--patch"] : []),
      base,
      "--",
      path ?? ".",
    ]);
  }
  return { git, diff };
}

export async function gitSummary(cwd: string): Promise<CommanderGitSummary> {
  try {
    const { git, diff } = await repository(cwd);
    const [branch, tracked, untracked] = await Promise.all([
      git(["symbolic-ref", "--quiet", "--short", "HEAD"], true),
      diff(),
      git(["ls-files", "--others", "--exclude-standard", "-z", "--", "."]),
    ]);
    const files: Extract<CommanderGitSummary, { available: true }>["files"][number][] = [];
    let truncated = !!(tracked.stdoutTruncated || untracked.stdoutTruncated);
    const paths = new Set<string>();
    for (const output of [tracked, untracked]) {
      for (const record of output.stdout.split("\0").slice(0, -1)) {
        if (files.length === MAX_FILES) {
          truncated = true;
          break;
        }
        const stats = output === tracked ? NUMSTAT.exec(record) : null;
        const path = stats?.[3] ?? record;
        if ((output === tracked && !stats) || !safePath(path)) {
          truncated = true;
          continue;
        }
        if (paths.has(path)) continue;
        paths.add(path);
        files.push({
          path,
          added: stats && stats[1] !== "-" ? Number(stats[1]) : null,
          removed: stats && stats[2] !== "-" ? Number(stats[2]) : null,
          untracked: output === untracked,
        });
      }
    }
    return {
      available: true,
      branch: redactProviderCredentials(branch.stdout.trim()) || null,
      files,
      truncated,
    };
  } catch {
    return { available: false };
  }
}

export async function gitDiff(cwd: string, path: string): Promise<CommanderGitDiff> {
  const unavailable = new Error("Git diff unavailable for this path.");
  if (!safePath(path)) throw unavailable;
  const { diff } = await repository(cwd);
  const { stdout, stdoutTruncated } = await diff(path);
  const end = stdout.indexOf("\0\0");
  if (end < 0 || NUMSTAT.exec(stdout.slice(0, end))?.[3] !== path) throw unavailable;
  const patch = stdout.slice(end + 2, stdoutTruncated ? stdout.lastIndexOf("\n") + 1 : undefined);
  return {
    path,
    patch: redactProviderCredentials(patch.replace(/[^\P{Cc}\n\t]/gu, "")),
    truncated: !!stdoutTruncated,
  };
}
