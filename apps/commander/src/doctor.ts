import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type {
  CommanderDoctorCheck,
  CommanderProject,
  CommanderProjectDoctor,
  CommanderTask,
} from "../../../packages/contracts/src/commander.ts";
import { PROVIDER_IDS } from "../../../packages/contracts/src/providerCli.ts";
import { detectPstackForProvider, resolveUserHome } from "./pstack.ts";
import { isGitRepository, isWorktreeDirty } from "./worktree.ts";

const VERIFY_SKILL_ROOTS = [
  join(".agents", "skills"),
  join(".claude", "skills"),
  join(".cursor", "skills"),
] as const;

function findVerifySkills(projectRoot: string): string[] {
  const found: string[] = [];
  for (const relRoot of VERIFY_SKILL_ROOTS) {
    const dir = join(projectRoot, relRoot);
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("verify-")) continue;
      const skillFile = join(dir, entry.name, "SKILL.md");
      if (existsSync(skillFile)) {
        found.push(join(relRoot, entry.name, "SKILL.md").replaceAll("\\", "/"));
      }
    }
  }
  return found;
}

export async function runProjectDoctor(
  project: CommanderProject,
  tasks: readonly CommanderTask[],
  explicitUserHome?: string,
): Promise<CommanderProjectDoctor> {
  const checks: CommanderDoctorCheck[] = [];
  const userHome = resolveUserHome(explicitUserHome);

  for (const provider of PROVIDER_IDS) {
    const pstack = detectPstackForProvider(provider, userHome);
    checks.push({
      id: `pstack.${provider}`,
      status: pstack.installed ? "ok" : "missing",
      detail: pstack.installed
        ? `pstack found for ${provider} at ${pstack.path}`
        : `pstack is not installed for ${provider}.`,
      fix: pstack.installed
        ? null
        : provider === "antigravity"
          ? "Install pstack into ~/.gemini/config/plugins/pstack (e.g. agy plugin install https://github.com/backnotprop/pstack)."
          : provider === "claude"
            ? "Install pstack into ~/.claude/plugins/pstack or ~/.claude/skills/poteto-mode."
            : "Install pstack skills into ~/.codex/skills/poteto-mode or ~/.agents/skills/poteto-mode.",
    });
  }

  const agentsMdPath = join(project.rootPath, "AGENTS.md");
  const hasAgentsMd = existsSync(agentsMdPath);
  checks.push({
    id: "repo.agents-md",
    status: hasAgentsMd ? "ok" : "missing",
    detail: hasAgentsMd
      ? `AGENTS.md present at ${agentsMdPath}`
      : "AGENTS.md is missing from the project root.",
    fix: hasAgentsMd
      ? null
      : "Add an AGENTS.md file at the project root documenting repo rules, verification commands, and boundaries.",
  });

  const verifySkills = findVerifySkills(project.rootPath);
  checks.push({
    id: "repo.verify-skill",
    status: verifySkills.length > 0 ? "ok" : "missing",
    detail:
      verifySkills.length > 0
        ? `Found verification skill(s): ${verifySkills.join(", ")}`
        : "No verify-<app> skill found under .agents/skills, .claude/skills, or .cursor/skills.",
    fix:
      verifySkills.length > 0
        ? null
        : "Create a verification skill under .agents/skills/verify-<app>/SKILL.md (e.g. run /create-verification-skill).",
  });

  const isGit = await isGitRepository(project.rootPath);
  const rootDirty = isGit ? await isWorktreeDirty(project.rootPath) : false;
  const worktreeTasks = tasks.filter((task) => task.worktreePath !== null);
  let dirtyWorktrees = 0;
  for (const task of worktreeTasks) {
    if (task.worktreePath && (await isWorktreeDirty(task.worktreePath))) {
      dirtyWorktrees += 1;
    }
  }
  checks.push({
    id: "git.worktree",
    status: !isGit ? "missing" : rootDirty || dirtyWorktrees > 0 ? "warn" : "ok",
    detail: !isGit
      ? "Project root is not a git repository."
      : `Git repository detected (root ${rootDirty ? "dirty" : "clean"}, ${worktreeTasks.length} task worktree(s), ${dirtyWorktrees} dirty).`,
    fix: !isGit
      ? "Initialize git in the project root (git init) to enable worktree-backed parallel tasks."
      : rootDirty || dirtyWorktrees > 0
        ? "Commit or stash uncommitted changes in dirty worktrees before running parallel or cleanup operations."
        : null,
  });

  const writeTasks = tasks.filter((task) => task.permissionProfile === "workspace-write").length;
  const readOnlyTasks = tasks.length - writeTasks;
  checks.push({
    id: "commander.permission-profile",
    status: writeTasks > 0 ? "ok" : "warn",
    detail: `New tasks default to read-only. Current tasks: ${writeTasks} workspace-write, ${readOnlyTasks} read-only.`,
    fix:
      writeTasks > 0
        ? null
        : "Pass --permission-profile workspace-write on tasks that should edit files and run verification commands.",
  });

  const modelsFile = join(userHome, ".agents", "pstack-models.md");
  const hasModelsFile = existsSync(modelsFile);
  checks.push({
    id: "pstack.models-config",
    status: hasModelsFile ? "ok" : "missing",
    detail: hasModelsFile
      ? `Found pstack model configuration at ${modelsFile}`
      : `Missing ${modelsFile}.`,
    fix: hasModelsFile
      ? null
      : "Run /setup-pstack to generate ~/.agents/pstack-models.md with per-role model and budget settings.",
  });

  const ready = checks.every((check) => check.status === "ok");
  return {
    projectId: project.id,
    rootPath: project.rootPath,
    ready,
    checks,
  };
}
