import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getCommanderHelp, parseCliInput } from "./cli.ts";

describe("Commander CLI parser", () => {
  it("accepts a task overview and one literal diff path, never a caller-supplied root", async () => {
    const parse = (...args: string[]) => parseCliInput(["task", ...args], async () => "");
    expect(await parse("overview", "task-1", "--json")).toEqual({
      command: { type: "tasks.overview", taskId: "task-1" },
      json: true,
    });
    expect(await parse("diff", "task-1", "--", "--source file")).toEqual({
      command: { type: "tasks.diff", taskId: "task-1", path: "--source file" },
      json: false,
    });
    await expect(parse("overview", "task-1", "--cwd", ".")).rejects.toThrow();
    await expect(parse("diff", "task-1")).rejects.toThrow();
    await expect(parse("diff", "task-1", "../outside")).rejects.toThrow();
  });

  it("parses a piped prompt into the validated command contract", async () => {
    const parsed = await parseCliInput(["chat", "task-1", "codex"], async () => "continue safely");
    expect(parsed.command).toEqual({
      type: "turns.start",
      taskId: "task-1",
      provider: "codex",
      prompt: "continue safely",
    });
  });

  it("resolves explicitly entered local project paths before dispatch", async () => {
    const parsed = await parseCliInput(["project", "create", ".", "--json"], async () => "");
    expect(parsed.command).toEqual({
      type: "projects.create",
      rootPath: resolve("."),
      pstackEnabled: false,
    });
  });

  it("rejects duplicate and unsupported flags", async () => {
    await expect(
      parseCliInput(["project", "list", "--json", "--json"], async () => ""),
    ).rejects.toThrow();
    await expect(parseCliInput(["project", "list", "--nope"], async () => "")).rejects.toThrow(
      /Unsupported option/,
    );
  });

  it("exposes readable help topics", () => {
    expect(getCommanderHelp().commands.length).toBeGreaterThan(10);
    expect(getCommanderHelp("history").commands.map((item) => item.name)).toEqual([
      "history get",
      "history search",
    ]);
    expect(() => getCommanderHelp("missing")).toThrow(/No help available/);
  });

  it("parses workflow routes and preserves explicit workflow options", async () => {
    const planned = await parseCliInput(
      [
        "workflow",
        "plan",
        "project-1",
        "Ship",
        "it",
        "--objective",
        "",
        "--kind",
        "feature",
        "--tier",
        "2",
        "--planners",
        "codex:gpt-5,claude:sonnet",
        "--pstack",
        "--worktrees",
        "--json",
      ],
      async () => "",
    );
    expect(planned.json).toBe(true);
    expect(planned.command).toEqual({
      type: "workflows.plan",
      projectId: "project-1",
      title: "Ship it",
      objective: "",
      kind: "feature",
      tier: 2,
      planners: [
        { provider: "codex", model: "gpt-5" },
        { provider: "claude", model: "sonnet" },
      ],
      pstack: true,
      useWorktrees: true,
    });

    const implementation = await parseCliInput(
      [
        "workflow",
        "implement",
        "task-1",
        "turn-1",
        "--implementer",
        "codex",
        "--allow-workspace-write",
        "--fallbacks",
        "claude:sonnet",
      ],
      async () => "",
    );
    expect(implementation.command).toEqual({
      type: "workflows.implement",
      taskId: "task-1",
      planTurnId: "turn-1",
      implementer: { provider: "codex" },
      allowWorkspaceWrite: true,
      fallbacks: [{ provider: "claude", model: "sonnet" }],
    });

    await expect(
      parseCliInput(
        ["workflow", "implement", "task-1", "turn-1", "--implementer", "codex"],
        async () => "",
      ),
    ).rejects.toThrow(/--allow-workspace-write is required/);
  });

  it("rejects duplicate workflow routes and documents workflow help", async () => {
    await expect(
      parseCliInput(
        [
          "workflow",
          "plan",
          "project-1",
          "Title",
          "--kind",
          "feature",
          "--tier",
          "1",
          "--planners",
          "codex, codex",
        ],
        async () => "",
      ),
    ).rejects.toThrow(/duplicate providers/);
    expect(getCommanderHelp("workflow").commands.map((item) => item.name)).toEqual([
      "workflow plan",
      "workflow implement",
      "workflow verify",
      "workflow synthesize",
    ]);
  });
});
