import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CommanderEvent,
  CommanderPanel,
  CommanderProjectDoctor,
  CommanderTask,
  CommanderTurn,
  CommanderTurnArtifact,
} from "../../../packages/contracts/src/commander.ts";
import type {
  ProviderId,
  ProviderProbe,
  ProviderRunResult,
} from "../../../packages/contracts/src/providerCli.ts";
import { openCommander } from "./dispatcher.ts";
import { runProvider } from "./providers/index.ts";
import { runGit } from "./worktree.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(dir: string): Promise<void> {
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.email", "test@example.com"]);
  await runGit(dir, ["config", "user.name", "Commander Test"]);
  writeFileSync(join(dir, "README.md"), "# Fixture Repo\n", "utf8");
  await runGit(dir, ["add", "README.md"]);
  await runGit(dir, ["commit", "-m", "initial commit"]);
}

function fakeProbe(provider: ProviderId): ProviderProbe {
  return {
    provider,
    executable: `fake-${provider}`,
    installed: true,
    version: "2.1.285",
    authentication: "authenticated",
    models: ["fake-model"],
    capabilities: { start: true, resume: true, stop: true, usage: true, fullAccess: false },
    pstack: { installed: true, path: `/fake/pstack/${provider}` },
  };
}

function writeFakeAntigravityApprovalCli(dir: string): string {
  const scriptPath = join(dir, "fake-agy.mjs");
  writeFileSync(
    scriptPath,
    `
const emit = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
if (process.argv.includes("--version")) {
  process.stdout.write("agy 1.5.22\\n");
  process.exit(0);
}
if (process.argv.includes("--status")) process.exit(0);
if (process.argv.includes("models")) { process.stdout.write("fake-model\\n"); process.exit(0); }
let stdin = "";
for await (const c of process.stdin) stdin += c.toString();
emit({ event: "init", conversation_id: "agy-conv-1" });
emit({ event: "approval_request", tool_name: "write_file", message: "Approval required for write_file" });
emit({ event: "result", result: { status: "ERROR" } });
process.exit(1);
`,
    "utf8",
  );
  if (process.platform === "win32") {
    const cmdPath = join(dir, "fake-agy.cmd");
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = join(dir, "fake-agy.sh");
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

describe("Commander pstack harness end-to-end", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("proves parallel workspace-write worktrees, pinned mode, 3-vendor panel, recall, continue verdict, evidence, doctor, and approval surfacing", async () => {
    const base = makeTempDir("commander-pstack-e2e-");
    const home = join(base, "vibeinator-home");
    const repo = join(base, "target-repo");
    const fakeUserHome = join(base, "user-home");
    const fakeBin = join(base, "fake-bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(fakeUserHome, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    await initGitRepo(repo);

    // Seed a screenshot artifact and decisions.tsv under the repo root for Item 7 proof.
    writeFileSync(
      join(repo, "proof.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    writeFileSync(
      join(repo, "decisions.tsv"),
      "ts\tphase\tdecision\twhy\tevidence\tresult\n2026-12-16T22:00:00Z\te2e\tVerified harness\tProve all 8 items\tproof.png\tgreen\n",
      "utf8",
    );

    const prevUserHome = process.env.COMMANDER_USER_HOME;
    process.env.COMMANDER_USER_HOME = fakeUserHome;

    const observedInvocations: Array<{
      provider: ProviderId;
      cwd: string;
      permissionProfile?: string;
      prompt: string;
    }> = [];
    let concurrentActive = 0;
    let peakConcurrent = 0;

    const commander = openCommander({
      home,
      providers: {
        probeProvider: async (provider) => fakeProbe(provider),
        runProvider: async (input) => {
          observedInvocations.push({
            provider: input.provider,
            cwd: input.cwd,
            permissionProfile: input.permissionProfile,
            prompt: input.prompt,
          });
          concurrentActive += 1;
          peakConcurrent = Math.max(peakConcurrent, concurrentActive);
          await new Promise((r) => setTimeout(r, 80));
          concurrentActive -= 1;
          const reply = input.prompt.includes("FINISH_VERDICT")
            ? `Checked proof.png.\nFINISH_VERDICT: met\nFINISH_EVIDENCE: All checks passed with proof.png`
            : `Reply from ${input.provider} in ${resolve(input.cwd)} referencing proof.png`;
          await input.onEvent({ type: "session", sessionId: `sess-${input.provider}` });
          await input.onEvent({ type: "text_delta", text: reply });
          await input.onEvent({ type: "result", status: "success" });
          const res: ProviderRunResult = {
            provider: input.provider,
            outcome: "completed",
            sessionId: `sess-${input.provider}`,
            exitCode: 0,
            evidence: "provider_result",
          };
          return res;
        },
      },
    });

    try {
      // Create project
      const projRes = await commander.dispatch({
        type: "projects.create",
        rootPath: repo,
        name: "Target Repo",
      });
      expect(projRes.ok).toBe(true);
      const projectId = (projRes as { ok: true; value: { project: { id: string } } }).value.project
        .id;

      // 1 & 2: Two workspace-write tasks run in parallel worktrees of one project
      const t1Res = await commander.dispatch({
        type: "tasks.create",
        projectId,
        title: "Parallel Task 1",
        permissionProfile: "workspace-write",
      });
      const t2Res = await commander.dispatch({
        type: "tasks.create",
        projectId,
        title: "Parallel Task 2",
        permissionProfile: "workspace-write",
      });
      const task1 = (t1Res as { ok: true; value: { task: CommanderTask } }).value.task;
      const task2 = (t2Res as { ok: true; value: { task: CommanderTask } }).value.task;
      expect(task1.permissionProfile).toBe("workspace-write");

      const wt1 = await commander.dispatch({
        type: "tasks.worktree.create",
        taskId: task1.id,
        baseBranch: "main",
      });
      const wt2 = await commander.dispatch({
        type: "tasks.worktree.create",
        taskId: task2.id,
        baseBranch: "main",
      });
      expect(wt1.ok).toBe(true);
      expect(wt2.ok).toBe(true);
      const wt1Path = (wt1 as { ok: true; value: { worktree: { worktreePath: string } } }).value
        .worktree.worktreePath;
      const wt2Path = (wt2 as { ok: true; value: { worktree: { worktreePath: string } } }).value
        .worktree.worktreePath;
      expect(wt1Path).not.toBe(wt2Path);

      const [r1, r2] = await Promise.all([
        commander.dispatch({
          type: "turns.start",
          taskId: task1.id,
          provider: "codex",
          prompt: "Edit in worktree 1",
        }),
        commander.dispatch({
          type: "turns.start",
          taskId: task2.id,
          provider: "claude",
          prompt: "Edit in worktree 2",
        }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(peakConcurrent).toBeGreaterThanOrEqual(2);

      // Dirty worktree removal is refused; dry-run on clean worktree succeeds
      writeFileSync(join(wt1Path, "dirty.txt"), "uncommitted\n", "utf8");
      expect(await commander.dispatch({ type: "tasks.overview", taskId: task1.id })).toMatchObject({
        value: {
          overview: { git: { available: true, files: [{ path: "dirty.txt", untracked: true }] } },
        },
      });
      expect(await commander.dispatch({ type: "tasks.overview", taskId: task2.id })).toMatchObject({
        value: { overview: { git: { available: true, files: [] } } },
      });
      const dirtyRemove = await commander.dispatch({
        type: "tasks.worktree.remove",
        taskId: task1.id,
      });
      expect(dirtyRemove.ok).toBe(false);
      if (!dirtyRemove.ok) expect(dirtyRemove.error.code).toBe("WORKTREE_DIRTY");

      const dryRunRemove = await commander.dispatch({
        type: "tasks.worktree.remove",
        taskId: task2.id,
        dryRun: true,
      });
      expect(dryRunRemove.ok).toBe(true);

      // 3: Pinned-mode preamble appears on every stored turn
      const pinnedTaskRes = await commander.dispatch({
        type: "tasks.create",
        projectId,
        title: "Pinned Task",
        pinnedInstruction: "Read <pstack>/skills/poteto-mode/SKILL.md in full before any work.",
        pinnedPath: resolve(fakeUserHome, "pstack"),
      });
      const pinnedTask = (pinnedTaskRes as { ok: true; value: { task: CommanderTask } }).value.task;
      const pinnedTurnRes = await commander.dispatch({
        type: "turns.start",
        taskId: pinnedTask.id,
        provider: "codex",
        prompt: "Check the architecture",
      });
      expect(pinnedTurnRes.ok).toBe(true);
      const pinnedTurn = (pinnedTurnRes as { ok: true; value: { turn: CommanderTurn } }).value.turn;
      expect(pinnedTurn.pinnedInstruction).toContain("skills/poteto-mode/SKILL.md");
      expect(pinnedTurn.pinnedPath).toBe(resolve(fakeUserHome, "pstack"));
      expect(
        observedInvocations
          .at(-1)
          ?.prompt.startsWith(
            `Read ${resolve(fakeUserHome, "pstack")}/skills/poteto-mode/SKILL.md`,
          ),
      ).toBe(true);

      // 4: Three-vendor panel plus judge completes
      const panelRes = await commander.dispatch({
        type: "panels.run",
        projectId,
        prompt: "Compare caching designs",
        providers: ["codex", "claude", "antigravity"],
        judgeProvider: "claude",
        useWorktrees: true,
        baseBranch: "main",
      });
      expect(panelRes.ok).toBe(true);
      const panel = (panelRes as { ok: true; value: { panel: CommanderPanel } }).value.panel;
      expect(panel.status).toBe("completed");
      expect(panel.crossVendor).toBe(true);
      expect(panel.seats).toHaveLength(3);
      expect(panel.judgeTurnId).toBeTruthy();

      // 5: Bounded recall packet attaches to next turn
      const recallRes = await commander.dispatch({
        type: "recall.prepare",
        taskId: pinnedTask.id,
        scope: "project",
        days: 7,
        query: "architecture",
      });
      expect(recallRes.ok).toBe(true);
      const recallId = (recallRes as { ok: true; value: { handoff: { id: string } } }).value.handoff
        .id;
      const recallTurn = await commander.dispatch({
        type: "turns.start",
        taskId: pinnedTask.id,
        provider: "claude",
        prompt: "Use prior context",
        recallHandoffId: recallId,
      });
      expect(recallTurn.ok).toBe(true);
      expect(observedInvocations.at(-1)?.prompt).toContain("[Commander bounded recall]");

      // 6: Continue turn records finish-condition verdict without auto-completing task
      const finishTaskRes = await commander.dispatch({
        type: "tasks.create",
        projectId,
        title: "Finish Condition Task",
        finishCondition: "All tests pass and proof.png exists",
      });
      const finishTask = (finishTaskRes as { ok: true; value: { task: CommanderTask } }).value.task;
      const contRes = await commander.dispatch({
        type: "turns.continue",
        taskId: finishTask.id,
        provider: "codex",
      });
      expect(contRes.ok).toBe(true);
      const contTurn = (
        contRes as { ok: true; value: { turn: CommanderTurn; task: CommanderTask } }
      ).value;
      expect(contTurn.turn.finishVerdict).toBe("met");
      expect(contTurn.turn.finishEvidence).toContain("proof.png");
      expect(contTurn.task.status).not.toBe("completed");

      // 7: Evidence view shows screenshot artifact and decisions.tsv
      const artifactsRes = await commander.dispatch({
        type: "artifacts.list",
        taskId: finishTask.id,
      });
      expect(artifactsRes.ok).toBe(true);
      const artifacts = (
        artifactsRes as { ok: true; value: { artifacts: readonly CommanderTurnArtifact[] } }
      ).value.artifacts;
      expect(artifacts.some((a) => a.kind === "screenshot" && a.label === "proof.png")).toBe(true);
      const decisionsRes = await commander.dispatch({
        type: "decisions.get",
        taskId: finishTask.id,
      });
      expect(decisionsRes.ok).toBe(true);
      expect(
        (decisionsRes as { ok: true; value: { decisions: readonly { phase: string }[] } }).value
          .decisions[0]?.phase,
      ).toBe("e2e");

      // 8: project doctor --json reports missing verify skill
      const doctorRes = await commander.dispatch({
        type: "projects.doctor",
        projectId,
      });
      expect(doctorRes.ok).toBe(true);
      const doctor = (doctorRes as { ok: true; value: { doctor: CommanderProjectDoctor } }).value
        .doctor;
      const verifyCheck = doctor.checks.find((c) => c.id === "repo.verify-skill");
      expect(verifyCheck?.status).toBe("missing");
      expect(verifyCheck?.fix).toBeTruthy();

      // 1 (approval surfacing): Fake Antigravity CLI raising approval fails clearly with approval_required
      const fakeAgy = writeFakeAntigravityApprovalCli(fakeBin);
      const approvalEvents: CommanderEvent["type"][] = [];
      const agyResult = await runProvider({
        provider: "antigravity",
        executable: fakeAgy,
        cwd: repo,
        permissionProfile: "workspace-write",
        prompt: "Write a file",
        signal: new AbortController().signal,
        onEvent: (event) => {
          if (event.type === "approval") approvalEvents.push("turn.approval");
        },
      });
      expect(agyResult.outcome).toBe("failed");
      expect(agyResult.evidence).toBe("approval_required");
      expect(approvalEvents).toContain("turn.approval");
    } finally {
      if (prevUserHome === undefined) delete process.env.COMMANDER_USER_HOME;
      else process.env.COMMANDER_USER_HOME = prevUserHome;
      await commander.close();
    }
  });
});
