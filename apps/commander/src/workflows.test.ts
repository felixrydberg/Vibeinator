import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type {
  CommanderResult,
  CommanderWorkflow,
  CommanderTask,
} from "../../../packages/contracts/src/commander.ts";
import type { RunProviderInput } from "./providers/index.ts";
import { openCommander } from "./dispatcher.ts";
import { runGit } from "./worktree.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
function ok(response: CommanderResult) {
  if (!response.ok) throw Error(response.error.code + " " + response.error.message);
  return response.value as { workflow: CommanderWorkflow; task: CommanderTask };
}
async function setup(
  mode:
    | "success"
    | "quota"
    | "uncertain"
    | "failure"
    | "stale"
    | "cancelled"
    | "unavailable"
    | "no-session" = "success",
  tier = 2,
  worktrees = false,
) {
  const home = mkdtempSync(join(tmpdir(), "cw-"));
  const root = mkdtempSync(join(tmpdir(), "cp-"));
  if (worktrees) {
    expect((await runGit(root, ["init", "-b", "main"])).status).toBe(0);
    expect(
      (
        await runGit(root, [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "--allow-empty",
          "-m",
          "fixture",
        ])
      ).status,
    ).toBe(0);
  }
  const calls: RunProviderInput[] = [];
  const open = () =>
    openCommander({
      home,
      providers: {
        probeProvider: async (provider) => ({
          provider,
          installed: true,
          authentication: "authenticated",
          models: ["alpha", "other"],
          capabilities: { start: true, resume: true, stop: true, usage: true, fullAccess: false },
        }),
        getProviderUsage: async (provider) => ({
          provider,
          supported: mode !== "stale",
          observedAt: new Date().toISOString(),
          windows:
            mode === "stale"
              ? []
              : [
                  {
                    label: "Account",
                    usedPercent: mode === "unavailable" && provider === "antigravity" ? 100 : 10,
                  },
                ],
        }),
        runProvider: async (input) => {
          calls.push(input);
          const sessionId =
            mode === "no-session" ? undefined : (input.sessionId ?? "session-" + calls.length);
          const fail =
            mode !== "success" &&
            mode !== "no-session" &&
            input.permissionProfile === "workspace-write" &&
            input.provider === "claude";
          if (fail && mode === "uncertain")
            return {
              provider: input.provider,
              outcome: "uncertain",
              evidence: "missing_terminal_record",
            };
          if (fail && mode === "cancelled")
            return { provider: input.provider, outcome: "cancelled", evidence: "signal" };
          if (sessionId) await input.onEvent({ type: "session", sessionId });
          await input.onEvent({
            type: "text_delta",
            text: fail
              ? "Completed: schema\nRemaining: tests"
              : "Proposal " + calls.length + " for " + input.provider,
          });
          await input.onEvent({
            type: "result",
            status: fail ? "error" : "success",
            usage: { inputTokens: 10, cachedInputTokens: 6, outputTokens: 4 },
          });
          return {
            provider: input.provider,
            sessionId,
            exitCode: fail ? 1 : 0,
            outcome: fail ? "failed" : "completed",
            evidence: "provider_result",
            ...(fail && mode !== "failure" ? { quotaExhausted: true } : {}),
          };
        },
      },
    });
  let commander = open();
  cleanup.push(async () => {
    await commander.close();
    for (const path of [home, root]) rmSync(path, { recursive: true, force: true });
  });
  const project = await commander.dispatch(
    { type: "projects.create", rootPath: root },
    { requestId: "repo" },
  );
  if (!project.ok || !("project" in project.value)) throw Error("project");
  const projectId = project.value.project.id;
  const start = {
    type: "workflows.plan",
    kind: "feature",
    projectId,
    tier,
    planners: [{ provider: "codex" }, { provider: "claude", model: "alpha" }],
    title: "Add audit trail",
    objective: "Track changes",
    pstack: true,
    useWorktrees: worktrees,
    pinnedInstruction: "Stay focused.",
  };
  const ids = new Set<string>();
  const { task, workflow } = ok(
    await commander.dispatch(start, {
      requestId: "make-plans",
      onEvent: (event) => {
        ids.add(event.requestId);
      },
    }),
  );
  expect([...ids]).toEqual(["make-plans"]);
  expect(workflow.phase).toBe("compare");
  expect(calls, JSON.stringify(workflow)).toHaveLength(2);
  expect(
    calls.every(
      (c) =>
        c.permissionProfile === "read-only" &&
        c.workflowReadOnly &&
        c.prompt.includes("multiphase") &&
        c.prompt.includes("pstack"),
    ),
  ).toBe(true);
  const win = workflow.plans[1]!;
  expect(win).toMatchObject({
    canResume: mode !== "no-session",
    totalTokens: 14,
    cachedInputTokens: 6,
    text: worktrees ? expect.stringContaining("for claude") : "Proposal 2 for claude",
  });
  const implement = {
    type: "workflows.implement",
    taskId: task.id,
    planTurnId: win.turnId,
    implementer: { provider: "claude", model: "alpha" },
    allowWorkspaceWrite: true,
    fallbacks: [{ provider: "antigravity", model: "other" }],
  };
  return {
    calls,
    win,
    projectId,
    start,
    implement,
    dispatch: (...args: Parameters<typeof commander.dispatch>) => commander.dispatch(...args),
    restart: async () => {
      await commander.close();
      commander = open();
    },
  };
}

it("keeps the original GitHub issue for each planner and synthesis after a restart and relink", async () => {
  const { calls, start, projectId, dispatch, restart } = await setup();
  expect(calls[0]!.prompt).not.toContain("https://github.com/");
  const githubIssue = { repo: "example/desktop", number: 42 };
  const linked = {
    ...start,
    kind: "bug",
    title: "Edited title",
    objective: "Edited brief",
    githubIssue,
  };
  const link = (githubRepo: string) => dispatch({ type: "projects.update", projectId, githubRepo });
  ok(await link(githubIssue.repo));
  const { task, workflow } = ok(await dispatch(linked, { requestId: "linked-plans" }));
  expect(workflow.githubIssue).toEqual(githubIssue);
  await restart();
  ok(await link("example/other"));
  expect(ok(await dispatch(linked, { requestId: "linked-plans" })).workflow.githubIssue).toEqual(
    githubIssue,
  );
  expect(await dispatch(linked)).toMatchObject({
    ok: false,
    error: { code: "ISSUE_REPOSITORY_CHANGED" },
  });
  ok(
    await dispatch({
      type: "workflows.synthesize",
      taskId: task.id,
      judge: { provider: "claude" },
    }),
  );
  expect(calls).toHaveLength(5);
  for (const { prompt } of calls.slice(2)) {
    expect(prompt).toContain("pstack Bug fix");
    expect(prompt).toContain("example/desktop#42");
    expect(prompt).toContain("https://github.com/example/desktop/issues/42");
    expect(prompt).toContain("Edited title");
    expect(prompt).toContain("Edited brief");
  }
});

it("resumes the winning planner task across restart without resending the full plan or permanently promoting permissions", async () => {
  const { calls, win, projectId, start, implement, dispatch, restart } = await setup();
  await restart();
  ok(await dispatch(start, { requestId: "make-plans" }));
  const result = ok(await dispatch(implement, { requestId: "approve" }));
  expect(result.workflow.phase).toBe("implemented");
  expect(result.task.id).toBe(win.taskId);
  expect(result.task.permissionProfile).toBe("read-only");
  expect(calls[2]).toMatchObject({
    sessionId: "session-2",
    permissionProfile: "workspace-write",
    model: "alpha",
    cwd: calls[1]!.cwd,
  });
  expect(calls[2]!.prompt).not.toContain(win.text);
  await restart();
  ok(await dispatch(implement, { requestId: "approve" }));
  expect(calls).toHaveLength(3);
  expect(await dispatch({ type: "tasks.list", projectId })).toMatchObject({
    value: { tasks: [{ id: win.taskId }] },
  });
  expect(await dispatch({ type: "tasks.get", taskId: win.taskId })).toMatchObject({
    value: {
      tokenUsage: { totalTokens: 42, reportedTurns: 3 },
      workflow: { phase: "implemented" },
    },
  });
  const review = ok(
    await dispatch({
      type: "workflows.verify",
      taskId: win.taskId,
      verifier: { provider: "codex" },
    }),
  );
  expect(review.workflow.phase).toBe("reviewed");
  expect(calls[3]).toMatchObject({ permissionProfile: "read-only", workflowReadOnly: true });
  expect(calls[3]!.sessionId).toBeUndefined();
  expect(calls[3]!.prompt).toContain(win.text);
});
it.each(["claude", "antigravity"])(
  "hands the selected proposal to a different model on %s",
  async (provider) => {
    const { calls, win, implement, dispatch } = await setup();
    ok(await dispatch({ ...implement, implementer: { provider, model: "other" }, fallbacks: [] }));
    expect(calls[2]!.sessionId).toBeUndefined();
    expect(calls[2]!.prompt).toContain(win.text);
    expect(calls[2]!.cwd).toBe(calls[1]!.cwd);
  },
);
it("hands off the selected plan when the planner returned no native session", async () => {
  const { calls, win, implement, dispatch } = await setup("no-session");
  const { workflow } = ok(await dispatch(implement));
  expect(calls[2]!.sessionId).toBeUndefined();
  expect(calls[2]!.prompt).toContain(win.text);
  expect(workflow.checkpoint).toContain("Fresh handoff");
  expect(workflow.checkpoint).toContain("6 cached input tokens reported");
});
it("skips an exhausted fallback and uses the next authorized route", async () => {
  const { calls, implement, dispatch } = await setup("unavailable");
  const { workflow } = ok(
    await dispatch({ ...implement, fallbacks: [...implement.fallbacks, { provider: "codex" }] }),
  );
  expect(calls.map((c) => c.provider)).toEqual(["codex", "claude", "claude", "codex"]);
  expect(workflow.phase).toBe("implemented");
});
it("allows synthesis without using an unrelated planner's native session", async () => {
  const { calls, implement, dispatch } = await setup();
  const { workflow } = ok(
    await dispatch({
      type: "workflows.synthesize",
      taskId: implement.taskId,
      judge: { provider: "claude" },
    }),
  );
  expect(workflow.plans).toHaveLength(3);
  expect(calls[2]!.prompt).toContain("Proposal 1");
  expect(calls[2]!.prompt).toContain("Proposal 2");
  expect(calls[2]!.sessionId).toBeUndefined();
});
it("hands off only an explicit quota failure to a pre-authorized target with a live quota and durable checkpoint", async () => {
  const { calls, win, implement, dispatch } = await setup("quota");
  const result = ok(await dispatch(implement));
  expect(result.workflow.phase).toBe("implemented");
  expect(calls).toHaveLength(4);
  expect(calls[3]).toMatchObject({
    provider: "antigravity",
    model: "other",
    permissionProfile: "workspace-write",
  });
  expect(calls[3]!.sessionId).toBeUndefined();
  expect(calls[3]!.prompt).toContain(win.text);
  expect(calls[3]!.prompt).toContain("Remaining: tests");
  expect(result.workflow.checkpoint).toContain("quota exhausted");
});
it.each(["failure", "uncertain", "cancelled", "stale"] as const)(
  "pauses on %s without dispatching fallback work",
  async (mode) => {
    const { calls, implement, dispatch, restart } = await setup(mode);
    expect(ok(await dispatch(implement)).workflow.phase).toBe("paused");
    await restart();
    expect(calls).toHaveLength(3);
  },
);
it("retains the winning isolated working directory and session when planners run concurrently", async () => {
  const { calls, win, implement, dispatch } = await setup("success", 3, true);
  expect(calls[0]!.cwd).not.toBe(calls[1]!.cwd);
  const claude = calls.find((c) => c.provider === "claude")!;
  const result = ok(await dispatch(implement));
  expect(result.task.id).toBe(win.taskId);
  expect(result.task.worktreePath).toBe(claude.cwd);
  expect(calls[2]!.cwd).toBe(claude.cwd);
  expect(calls[2]!.sessionId).toBeDefined();
});
it("never authorizes a fallback after the workflow is stopped", async () => {
  const { calls, implement, dispatch } = await setup("quota");
  const controller = new AbortController();
  ok(
    await dispatch(implement, {
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === "turn.finished") controller.abort();
      },
    }),
  );
  expect(calls).toHaveLength(3);
});
it("refuses a second implementation racing for another planner", async () => {
  const { calls, implement, dispatch } = await setup();
  const view = ok(await dispatch({ type: "tasks.get", taskId: implement.taskId })).workflow;
  const results = await Promise.all([
    dispatch(implement),
    dispatch({ ...implement, planTurnId: view.plans[0]!.turnId }),
  ]);
  expect(results.filter((result) => result.ok)).toHaveLength(1);
  expect(calls).toHaveLength(3);
});
it("requires a fresh manual choice at tier four and refuses stale plans", async () => {
  const { calls, win, implement, dispatch } = await setup("success", 4);
  expect((await dispatch(implement)).ok).toBe(false);
  ok(
    await dispatch({
      type: "turns.start",
      taskId: win.taskId,
      provider: "codex",
      prompt: "new request",
    }),
  );
  expect(await dispatch({ ...implement, fallbacks: [] })).toMatchObject({
    ok: false,
    error: { code: "STALE_SOURCE_TURN" },
  });
  expect(calls).toHaveLength(3);
});
