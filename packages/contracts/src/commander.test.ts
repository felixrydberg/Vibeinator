import { describe, expect, it } from "vitest";
import {
  parseCommanderCommand,
  parseCommanderMessageIssue,
  parseGitHubIssueRef,
} from "./commander.ts";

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

  it("validates displayPrompt and githubIssue on turns.start and workflows.plan", () => {
    expect(
      parseCommanderCommand({
        type: "turns.start",
        taskId: "task-1",
        provider: "codex",
        prompt: "full dispatch prompt",
        displayPrompt: "",
        githubIssue: { repo: "https://github.com/example/demo.git", number: 42, title: "Bug" },
      }),
    ).toMatchObject({
      type: "turns.start",
      prompt: "full dispatch prompt",
      displayPrompt: "",
      githubIssue: { repo: "example/demo", number: 42, title: "Bug" },
    });

    expect(
      parseCommanderCommand({
        type: "workflows.plan",
        projectId: "project-1",
        title: "Bug",
        objective: "Full body",
        displayPrompt: "",
        githubIssue: { repo: "example/demo", number: 42 },
        kind: "bug",
        tier: 2,
        planners: [route("codex")],
        pstack: false,
        useWorktrees: false,
      }),
    ).toMatchObject({
      type: "workflows.plan",
      displayPrompt: "",
    });

    expect(parseCommanderMessageIssue({ repo: "example/demo", number: 7 })).toEqual({
      repo: "example/demo",
      number: 7,
    });
    for (const bad of [
      { repo: "example/demo", number: 0 },
      { repo: "example/demo", number: Number.MAX_SAFE_INTEGER + 1 },
      { repo: "https://other.invalid/demo", number: 1 },
      { repo: "example/demo", number: 1, extra: true },
      { repo: "example/demo", number: 1, title: "x".repeat(1001) },
    ]) {
      expect(() => parseCommanderMessageIssue(bad)).toThrow();
    }
  });
});
