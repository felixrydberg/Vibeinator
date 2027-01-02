import { describe, expect, it } from "vitest";
import { parseCommanderCommand, parseGitHubIssueRef } from "./commander.ts";

const route = (provider: string, model?: string) => ({
  provider,
  ...(model === undefined ? {} : { model }),
});

describe("workflow Commander commands", () => {
  it.each([0, -1, 1.1, "1", Number.MAX_SAFE_INTEGER + 1, undefined])(
    "rejects invalid GitHub issue number %s",
    (number) => {
      expect(() => parseGitHubIssueRef({ repo: "example/demo", number })).toThrow();
    },
  );
  it("rejects supplied URLs and non-GitHub origins in issue references", () => {
    expect(() =>
      parseGitHubIssueRef({ repo: "example/demo", number: 1, url: "https://other.invalid" }),
    ).toThrow();
    expect(() => parseGitHubIssueRef({ repo: "https://other.invalid/demo", number: 1 })).toThrow();
  });
  it("validates a plan and permits an empty objective", () => {
    expect(
      parseCommanderCommand({
        type: "workflows.plan",
        projectId: "project-1",
        title: "A feature",
        objective: "",
        kind: "feature",
        tier: 2,
        planners: [route("codex"), route("claude", "sonnet")],
        pstack: false,
        useWorktrees: true,
      }),
    ).toMatchObject({
      type: "workflows.plan",
      objective: "",
      planners: [route("codex"), route("claude", "sonnet")],
    });
  });

  it("rejects unknown route fields and duplicate providers", () => {
    expect(() =>
      parseCommanderCommand({
        type: "workflows.verify",
        taskId: "task-1",
        verifier: { provider: "codex", unexpected: true },
      }),
    ).toThrow(/unexpected is not supported/);

    expect(() =>
      parseCommanderCommand({
        type: "workflows.plan",
        projectId: "project-1",
        title: "A feature",
        objective: "",
        kind: "feature",
        tier: 1,
        planners: [route("codex"), route("codex", "other")],
        pstack: false,
        useWorktrees: false,
      }),
    ).toThrow(/duplicate providers/);
  });

  it("requires implementation workspace write and unique fallback providers", () => {
    expect(() =>
      parseCommanderCommand({
        type: "workflows.implement",
        taskId: "task-1",
        planTurnId: "turn-1",
        implementer: route("codex"),
        allowWorkspaceWrite: false,
        fallbacks: [],
      }),
    ).toThrow(/allowWorkspaceWrite/);

    expect(() =>
      parseCommanderCommand({
        type: "workflows.implement",
        taskId: "task-1",
        planTurnId: "turn-1",
        implementer: route("codex"),
        allowWorkspaceWrite: true,
        fallbacks: [route("codex")],
      }),
    ).toThrow(/implementer/);
  });

  it("validates tasks.archive force option", () => {
    expect(
      parseCommanderCommand({
        type: "tasks.archive",
        taskId: "task-1",
        archived: true,
        force: true,
      }),
    ).toEqual({
      type: "tasks.archive",
      taskId: "task-1",
      archived: true,
      force: true,
    });

    const unforced = parseCommanderCommand({
      type: "tasks.archive",
      taskId: "task-1",
      archived: true,
      force: false,
    });
    expect(unforced).toEqual({
      type: "tasks.archive",
      taskId: "task-1",
      archived: true,
    });
    expect("force" in unforced).toBe(false);

    expect(() =>
      parseCommanderCommand({
        type: "tasks.archive",
        taskId: "task-1",
        archived: false,
        force: true,
      }),
    ).toThrow(/only supported when archived is true/);

    expect(() =>
      parseCommanderCommand({
        type: "tasks.archive",
        taskId: "task-1",
        archived: true,
        force: "yes",
      }),
    ).toThrow(/must be boolean/);
  });
});
