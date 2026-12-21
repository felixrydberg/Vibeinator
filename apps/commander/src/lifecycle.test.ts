import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CommanderProvider,
  CommanderResult,
  CommanderTask,
} from "../../../packages/contracts/src/commander.ts";
import type { ProviderProbe } from "../../../packages/contracts/src/providerCli.ts";
import { spawnProcess } from "../../../packages/shared/src/processRuntime.ts";
import { openCommander, type CommanderOptions } from "./dispatcher.ts";

type RunProvider = NonNullable<NonNullable<CommanderOptions["providers"]>["runProvider"]>;
type RunInput = Parameters<RunProvider>[0];
type ContextApi = NonNullable<CommanderOptions["context"]>;

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), "vibeinator-commander-lifecycle-"));
  homes.push(home);
  return home;
}

function database(home: string): DatabaseSync {
  const db = new DatabaseSync(join(home, "userdata", "commander.sqlite"));
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function expectSuccess<T>(result: CommanderResult): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value as T;
}

function expectError(result: CommanderResult, code: string): void {
  expect(result).toMatchObject({ ok: false, error: { code } });
}

async function createProjectTask(
  commander: ReturnType<typeof openCommander>,
  title = "Lifecycle",
  rootPath = process.cwd(),
) {
  const project = expectSuccess<{ project: { id: string } }>(
    await commander.dispatch({
      type: "projects.create",
      rootPath,
      name: title,
    }),
  );
  const task = expectSuccess<{ task: { id: string } }>(
    await commander.dispatch({
      type: "tasks.create",
      projectId: project.project.id,
      title,
    }),
  );
  return { projectId: project.project.id, taskId: task.task.id };
}

function probe(provider: CommanderProvider): ProviderProbe {
  return {
    provider,
    installed: true,
    authentication: "authenticated",
    models: ["fixture-model"],
    capabilities: { start: true, resume: true, stop: true, usage: true, fullAccess: false },
  };
}

function providers(
  runProvider: RunProvider,
  models?: (provider: CommanderProvider) => readonly string[],
) {
  return {
    probeProvider: async (provider: CommanderProvider) => ({
      ...probe(provider),
      models: models?.(provider) ?? ["fixture-model"],
    }),
    getProviderUsage: async (provider: CommanderProvider) => ({
      provider,
      supported: false,
      observedAt: new Date().toISOString(),
      windows: [],
    }),
    runProvider,
  };
}

const emptySummary: ContextApi["refreshSummary"] = async (_db, scope) => ({
  scope,
  revision: null,
  content: null,
  updatedAt: null,
  refresh: "empty",
});

function context(prepareHandoff?: ContextApi["prepareHandoff"]): ContextApi {
  return {
    prepareHandoff:
      prepareHandoff ??
      (async (_db, input) => ({
        id: `test-handoff-${input.requestId}`,
        taskId: input.taskId,
        sourceTurnId: input.sourceTurnId ?? null,
        targetProvider: input.targetProvider ?? null,
        targetModel: input.targetModel ?? null,
        packet: { currentRequest: input.currentRequest },
        status: "ready",
        createdAt: new Date().toISOString(),
        dispatchText: `fresh packet: ${input.currentRequest}`,
      })),
    refreshSummary: emptySummary,
  };
}

function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolveExit());
  });
}

function waitForOutput(child: ChildProcess, marker: string): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    let output = "";
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for child marker ${marker}. Output: ${output}`)),
      10_000,
    );
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const append = (chunk: string) => {
      output += chunk;
      if (output.includes(marker)) {
        clearTimeout(timer);
        resolveOutput(output);
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("Commander session lifecycle", () => {
  it("persists unread thread state across restart and clears it when read", async () => {
    const home = newHome();
    const commander = openCommander({ home });
    const { taskId, projectId } = await createProjectTask(commander, "Unread thread");
    try {
      const before = expectSuccess<{ task: CommanderTask }>(
        await commander.dispatch({ type: "tasks.get", taskId }),
      );
      expect(before.task.unread).toBe(false);

      const marked = expectSuccess<{ task: CommanderTask }>(
        await commander.dispatch({ type: "tasks.update", taskId, unread: true }),
      );
      expect(marked.task).toMatchObject({ unread: true, updatedAt: before.task.updatedAt });
      expect(
        expectSuccess<{ tasks: CommanderTask[] }>(
          await commander.dispatch({ type: "tasks.list", projectId, unreadOnly: true }),
        ).tasks.map((task) => task.id),
      ).toEqual([taskId]);
    } finally {
      await commander.close();
    }

    const reopened = openCommander({ home });
    try {
      expect(
        expectSuccess<{ task: CommanderTask }>(
          await reopened.dispatch({ type: "tasks.get", taskId }),
        ).task.unread,
      ).toBe(true);
      expectSuccess(await reopened.dispatch({ type: "tasks.update", taskId, unread: false }));
      expect(
        expectSuccess<{ tasks: CommanderTask[] }>(
          await reopened.dispatch({ type: "tasks.list", projectId, unreadOnly: true }),
        ).tasks,
      ).toEqual([]);
    } finally {
      await reopened.close();
    }
  });

  it("keeps recorded subagents separate from parent messages and other tasks after restart", async () => {
    const home = newHome();
    const commander = openCommander({
      home,
      providers: providers(async ({ provider, onEvent }) => {
        await onEvent({
          type: "subagent",
          agent: { id: "review", state: "started", name: "Reviewer" },
        });
        await onEvent({
          type: "subagent",
          agent: { id: "review", state: "message", role: "user", text: "Check edits" },
        });
        await onEvent({
          type: "subagent",
          agent: { id: "review", state: "message", role: "assistant", text: "Checked" },
        });
        await onEvent({ type: "subagent", agent: { id: "review", state: "completed" } });
        await onEvent({ type: "subagent", agent: { id: "other", state: "started" } });
        await onEvent({ type: "text_delta", text: "Parent reply" });
        await onEvent({ type: "result", status: "success" });
        return { provider, outcome: "completed", exitCode: 0, evidence: "provider_result" };
      }),
    });
    const { taskId, projectId } = await createProjectTask(commander, "Overview", newHome());
    const other = expectSuccess<{ task: { id: string } }>(
      await commander.dispatch({
        type: "tasks.create",
        projectId,
        title: "Other task",
      }),
    );
    try {
      expectSuccess(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "Inspect",
        }),
      );
    } finally {
      await commander.close();
    }
    const reopened = openCommander({ home });
    try {
      expect(await reopened.dispatch({ type: "tasks.overview", taskId })).toMatchObject({
        ok: true,
        value: {
          overview: {
            git: { available: false },
            truncated: false,
            subagents: [
              { id: "other", state: "unknown", messages: [] },
              {
                id: "review",
                provider: "codex",
                name: "Reviewer",
                state: "completed",
                messages: [
                  { role: "user", text: "Check edits" },
                  { role: "assistant", text: "Checked" },
                ],
              },
            ],
          },
        },
      });
      expect(await reopened.dispatch({ type: "history.get", taskId })).toMatchObject({
        value: { messages: [{ content: "Inspect" }, { content: "Parent reply" }] },
      });
      expect(
        await reopened.dispatch({ type: "tasks.overview", taskId: other.task.id }),
      ).toMatchObject({
        value: { overview: { subagents: [] } },
      });
    } finally {
      await reopened.close();
    }
  });

  it("keeps Codex and Claude threads visible after a full page of old Antigravity events", async () => {
    const commander = openCommander({
      home: newHome(),
      context: context(),
      providers: providers(async ({ provider, onEvent }) => {
        const count = provider === "antigravity" ? 256 : 1;
        for (let i = 0; i < count; i++) {
          await onEvent({ type: "subagent", agent: { id: "review", state: "started" } });
        }
        await onEvent({ type: "result", status: "success" });
        return { provider, outcome: "completed", exitCode: 0, evidence: "provider_result" };
      }),
    });
    try {
      const { taskId } = await createProjectTask(commander, "Subagents", newHome());
      for (const provider of ["codex", "claude", "antigravity"]) {
        expectSuccess(
          await commander.dispatch({ type: "turns.start", taskId, provider, prompt: "Inspect" }),
        );
      }
      expect(await commander.dispatch({ type: "tasks.overview", taskId })).toMatchObject({
        value: {
          overview: {
            truncated: false,
            subagents: [{ provider: "claude" }, { provider: "codex" }],
          },
        },
      });
    } finally {
      await commander.close();
    }
  });

  it("commits the exact prompt, NUL-containing deltas, events, and usage before publication", async () => {
    const home = newHome();
    const text = "left\0middle\0right";
    let inputPrompt = "";
    const observed: Array<{
      event: string;
      userText?: string;
      assistantText?: string;
      deltaCommitted?: boolean;
    }> = [];
    const commander = openCommander({
      home,
      providers: providers(async (input) => {
        inputPrompt = input.prompt;
        await input.onEvent({ type: "session", sessionId: "codex-native-1" });
        await input.onEvent({ type: "text_delta", text });
        await input.onEvent({
          type: "result",
          status: "success",
          usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
        });
        return {
          provider: input.provider,
          outcome: "completed",
          sessionId: "codex-native-1",
          exitCode: 0,
          evidence: "provider_result",
        };
      }),
    });

    try {
      const { taskId } = await createProjectTask(commander);
      const prompt = "request with \0 preserved";
      const result = expectSuccess<{
        turn: { id: string; deliveryState: string; outcome: string };
      }>(
        await commander.dispatch(
          { type: "turns.start", taskId, provider: "codex", prompt },
          {
            onEvent: async (event) => {
              if (!("taskId" in event)) return;
              const history = expectSuccess<{ messages: Array<{ role: string; content: string }> }>(
                await commander.dispatch({ type: "history.get", taskId }),
              );
              const events = expectSuccess<{ events: Array<{ kind: string; payload: unknown }> }>(
                await commander.dispatch({ type: "events.get", taskId }),
              );
              const userText = history.messages.find((message) => message.role === "user")?.content;
              const assistantText = history.messages.find(
                (message) => message.role === "assistant",
              )?.content;
              observed.push({
                event: event.type,
                ...(userText !== undefined ? { userText } : {}),
                ...(assistantText !== undefined ? { assistantText } : {}),
                ...(event.type === "turn.text.delta"
                  ? {
                      deltaCommitted: events.events.some(
                        (stored) => stored.kind === "turn.text.delta" && stored.payload !== null,
                      ),
                    }
                  : {}),
              });
            },
          },
        ),
      );

      expect(inputPrompt).toBe(prompt);
      expect(result.turn).toMatchObject({ deliveryState: "delivered", outcome: "completed" });
      expect(observed.find((entry) => entry.event === "turn.prepared")).toMatchObject({
        userText: prompt,
      });
      expect(observed.find((entry) => entry.event === "turn.text.delta")).toMatchObject({
        userText: prompt,
        assistantText: text,
        deltaCommitted: true,
      });
      const history = expectSuccess<{ messages: Array<{ role: string; content: string }> }>(
        await commander.dispatch({ type: "history.get", taskId }),
      );
      expect(history.messages.map(({ role, content }) => [role, content])).toEqual([
        ["user", prompt],
        ["assistant", text],
      ]);
      const usage = expectSuccess<{ usage: { recordedTotals: Record<string, number> } }>(
        await commander.dispatch({
          type: "providers.usage",
          provider: "codex",
        }),
      );
      expect(usage.usage.recordedTotals).toEqual({
        inputTokens: 7,
        outputTokens: 3,
        totalTokens: 10,
      });
    } finally {
      await commander.close();
    }
  });

  it("rejects mismatched provider probes, unknown advertised models, and roots that would resolve from CWD", async () => {
    const home = newHome();
    let calls = 0;
    const commander = openCommander({
      home,
      providers: {
        probeProvider: async (provider) => probe(provider),
        runProvider: async (input) => {
          calls += 1;
          return {
            provider: input.provider,
            outcome: "completed",
            exitCode: 0,
            evidence: "provider_result",
          };
        },
      },
    });
    const mismatchedHome = newHome();
    const mismatchedProvider = openCommander({
      home: mismatchedHome,
      providers: {
        probeProvider: async (provider) => ({ ...probe(provider), provider: "claude" }),
        runProvider: async (input) => {
          calls += 1;
          return {
            provider: input.provider,
            outcome: "completed",
            exitCode: 0,
            evidence: "provider_result",
          };
        },
      },
    });

    try {
      const { projectId, taskId } = await createProjectTask(commander);
      const relativeProject = await commander.dispatch({
        type: "projects.create",
        rootPath: "relative\\workspace",
        name: "Must reject relative roots",
      });
      expectError(relativeProject, "PROJECT_ROOT_NOT_ABSOLUTE");

      const unknownModel = await commander.dispatch({
        type: "turns.start",
        taskId,
        provider: "antigravity",
        model: "not-advertised",
        prompt: "model rejection",
      });
      expectError(unknownModel, "MODEL_UNSUPPORTED");

      const db = database(home);
      try {
        const invalidRoot =
          process.platform === "win32" ? "/synthetic/path" : "relative\\workspace";
        db.prepare("UPDATE projects SET root_path=? WHERE id=?").run(invalidRoot, projectId);
      } finally {
        db.close();
      }
      const invalidRootDispatch = await commander.dispatch({
        type: "turns.start",
        taskId,
        provider: "codex",
        prompt: "must not dispatch at CWD",
      });
      expectError(invalidRootDispatch, "PROJECT_ROOT_NOT_ABSOLUTE");

      const { taskId: mismatchedTaskId } = await createProjectTask(mismatchedProvider);
      expectError(
        await mismatchedProvider.dispatch({
          type: "turns.start",
          taskId: mismatchedTaskId,
          provider: "codex",
          prompt: "wrong probe provider",
        }),
        "PROVIDER_PROTOCOL",
      );
      expect(calls).toBe(0);
      const dbAfter = database(home);
      try {
        expect(dbAfter.prepare("SELECT count(*) AS count FROM turns").get()).toMatchObject({
          count: 0,
        });
      } finally {
        dbAfter.close();
      }
    } finally {
      await mismatchedProvider.close();
      await commander.close();
    }
  });

  it("resumes only the latest same-provider native session and rebuilds handoff context when switching back", async () => {
    const home = newHome();
    const inputs: RunInput[] = [];
    const handoffRequests: string[] = [];
    let packetOrdinal = 0;
    const runProvider: RunProvider = async (input) => {
      inputs.push(input);
      const sessionId = input.sessionId ?? `${input.provider}-session-${inputs.length}`;
      await input.onEvent({ type: "session", sessionId });
      await input.onEvent({ type: "result", status: "success" });
      return {
        provider: input.provider,
        outcome: "completed",
        sessionId,
        exitCode: 0,
        evidence: "provider_result",
      };
    };
    const commander = openCommander({
      home,
      providers: providers(runProvider),
      context: context(async (_db, input) => {
        packetOrdinal += 1;
        handoffRequests.push(input.currentRequest);
        return {
          id: `handoff-${packetOrdinal}`,
          taskId: input.taskId,
          sourceTurnId: input.sourceTurnId ?? null,
          targetProvider: input.targetProvider ?? null,
          targetModel: input.targetModel ?? null,
          packet: { packetOrdinal },
          status: "ready",
          createdAt: new Date().toISOString(),
          dispatchText: `packet-${packetOrdinal}: ${input.currentRequest}`,
        };
      }),
    });

    try {
      const { taskId } = await createProjectTask(commander);
      const initial = expectSuccess<{ turn: { id: string } }>(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "initial request",
        }),
      );
      expect(inputs[0]?.sessionId).toBeUndefined();

      const wrongProvider = await commander.dispatch({
        type: "turns.resume",
        taskId,
        sourceTurnId: initial.turn.id,
        provider: "claude",
        prompt: "must not resume another provider's session",
      });
      expectError(wrongProvider, "SESSION_NOT_RESUMABLE");
      expect(inputs).toHaveLength(1);

      const resumed = expectSuccess<{ turn: { id: string } }>(
        await commander.dispatch({
          type: "turns.resume",
          taskId,
          sourceTurnId: initial.turn.id,
          provider: "codex",
          prompt: "new follow-up input",
        }),
      );
      expect(inputs[1]).toMatchObject({
        sessionId: "codex-session-1",
        prompt: "new follow-up input",
      });

      const stale = await commander.dispatch({
        type: "turns.resume",
        taskId,
        sourceTurnId: initial.turn.id,
        provider: "codex",
        prompt: "stale source must not run",
      });
      expectError(stale, "STALE_SOURCE_TURN");
      expect(inputs).toHaveLength(2);

      const switched = expectSuccess<{ turn: { id: string } }>(
        await commander.dispatch({
          type: "turns.handoff",
          sourceTurnId: resumed.turn.id,
          provider: "claude",
          prompt: "move to Claude",
        }),
      );
      const switchedBack = await commander.dispatch({
        type: "turns.handoff",
        sourceTurnId: switched.turn.id,
        provider: "codex",
        prompt: "move back to Codex",
      });
      expect(switchedBack.ok).toBe(true);
      expect(inputs[2]).toMatchObject({ provider: "claude", prompt: "packet-1: move to Claude" });
      expect(inputs[3]).toMatchObject({
        provider: "codex",
        prompt: "packet-2: move back to Codex",
      });
      expect(inputs[2]?.sessionId).toBeUndefined();
      expect(inputs[3]?.sessionId).toBeUndefined();
      expect(handoffRequests).toEqual(["move to Claude", "move back to Codex"]);
      const history = expectSuccess<{ messages: Array<{ role: string; content: string }> }>(
        await commander.dispatch({ type: "history.get", taskId }),
      );
      expect(
        history.messages
          .filter((message) => message.role === "user")
          .map((message) => message.content),
      ).toEqual(["initial request", "new follow-up input", "move to Claude", "move back to Codex"]);
    } finally {
      await commander.close();
    }
  });

  it("counts each chat turn once across retries, providers, missing usage and restart", async () => {
    const home = newHome();
    let turnIndex = 0;
    const commander = openCommander({
      home,
      context: context(),
      providers: providers(async (input) => {
        const usage = [
          {
            inputTokens: 9,
            outputTokens: 4,
            cachedInputTokens: 3,
            thinkingTokens: 2,
            totalTokens: 18,
          },
          { inputTokens: 10, outputTokens: 5, cachedInputTokens: 8, thinkingTokens: 3 },
          { inputTokens: 4 },
        ][turnIndex++];
        if (usage) {
          await input.onEvent({ type: "usage", usage });
          await input.onEvent({ type: "result", status: "success", usage });
        }
        return {
          provider: input.provider,
          outcome: "completed",
          exitCode: 0,
          evidence: "provider_result",
        };
      }),
    });
    const { taskId, projectId } = await createProjectTask(commander);
    try {
      const request = { type: "turns.start", taskId, provider: "codex", prompt: "start" };
      const first = expectSuccess<{ turn: { id: string } }>(
        await commander.dispatch(request, { requestId: "usage-request-1" }),
      );
      expectSuccess(await commander.dispatch(request, { requestId: "usage-request-1" }));
      expect(turnIndex).toBe(1);
      const second = expectSuccess<{ turn: { id: string } }>(
        await commander.dispatch({
          type: "turns.handoff",
          sourceTurnId: first.turn.id,
          provider: "claude",
          prompt: "switch",
        }),
      );
      const third = expectSuccess<{ turn: { id: string } }>(
        await commander.dispatch({ ...request, provider: "claude", prompt: "partial telemetry" }),
      );
      const db = database(home);
      try {
        const setTurnTimes = db.prepare("UPDATE turns SET started_at=?,finished_at=? WHERE id=?");
        setTurnTimes.run("2024-01-01T00:00:00.000Z", "2024-01-01T00:00:02.000Z", first.turn.id);
        setTurnTimes.run("2024-01-01T00:00:03.000Z", "2024-01-01T00:00:06.000Z", second.turn.id);
        setTurnTimes.run("2024-01-01T00:00:06.000Z", "2024-01-01T00:00:08.000Z", third.turn.id);
      } finally {
        db.close();
      }
      const other = expectSuccess<{ task: { id: string } }>(
        await commander.dispatch({ type: "tasks.create", projectId, title: "Other chat" }),
      );
      expect(
        await commander.dispatch({ type: "tasks.usage", taskId: other.task.id }),
      ).toMatchObject({
        value: {
          tokenUsage: {
            totalTokens: 0,
            turnCount: 0,
            reportedTurns: 0,
            input: { tokens: null, reportedTurns: 0 },
            output: { tokens: null, reportedTurns: 0 },
            cachedInput: { tokens: null, reportedTurns: 0 },
            outputRate: null,
          },
        },
      });
      expectSuccess(await commander.dispatch({ ...request, taskId: other.task.id }));
      expect(
        await commander.dispatch({ type: "tasks.usage", taskId: other.task.id }),
      ).toMatchObject({
        value: {
          tokenUsage: {
            totalTokens: null,
            turnCount: 1,
            reportedTurns: 0,
            input: { tokens: null, reportedTurns: 0 },
            output: { tokens: null, reportedTurns: 0 },
            cachedInput: { tokens: null, reportedTurns: 0 },
            outputRate: null,
          },
        },
      });
    } finally {
      await commander.close();
    }
    const reopened = openCommander({ home });
    try {
      for (const type of ["tasks.get", "tasks.usage"]) {
        expect(await reopened.dispatch({ type, taskId })).toMatchObject({
          ok: true,
          value: {
            tokenUsage: {
              turnCount: 3,
              reportedTurns: 2,
              totalTokens: 33,
              input: { tokens: 23, reportedTurns: 3 },
              output: { tokens: 9, reportedTurns: 2 },
              cachedInput: { tokens: 11, reportedTurns: 2 },
              outputRate: { tokensPerSecond: 1.8, measuredTurns: 2 },
            },
          },
        });
      }
    } finally {
      await reopened.close();
    }
  });

  it("blocks uncertain delivery until explicit reconciliation and never replays a saved prompt", async () => {
    const home = newHome();
    const prompts: string[] = [];
    const commander = openCommander({
      home,
      providers: providers(async (input) => {
        prompts.push(input.prompt);
        if (prompts.length === 1) {
          return {
            provider: input.provider,
            outcome: "uncertain",
            evidence: "missing_terminal_record",
          };
        }
        return {
          provider: input.provider,
          outcome: "completed",
          exitCode: 0,
          evidence: "provider_result",
        };
      }),
    });

    try {
      const { taskId } = await createProjectTask(commander);
      const command = {
        type: "turns.start",
        taskId,
        provider: "codex",
        prompt: "possibly delivered",
      } as const;
      const first = expectSuccess<{ turn: { id: string; deliveryState: string; outcome: string } }>(
        await commander.dispatch(command, { requestId: "uncertain-turn" }),
      );
      expect(first.turn).toMatchObject({ deliveryState: "uncertain", outcome: "uncertain" });

      const duplicate = await commander.dispatch(command, { requestId: "uncertain-turn" });
      expect(duplicate.ok).toBe(true);
      expect(prompts).toEqual(["possibly delivered"]);

      const blocked = await commander.dispatch({
        type: "turns.start",
        taskId,
        provider: "codex",
        prompt: "retry",
      });
      expectError(blocked, "RECONCILIATION_REQUIRED");
      expect(prompts).toEqual(["possibly delivered"]);

      const reconciliation = expectSuccess<{ turn: { deliveryState: string } }>(
        await commander.dispatch({
          type: "turns.reconcile",
          turnId: first.turn.id,
          resolution: "not-delivered",
          evidence: "Provider process was confirmed absent before accepting input.",
        }),
      );
      expect(reconciliation.turn.deliveryState).toBe("not-delivered");
      expect(prompts).toEqual(["possibly delivered"]);

      const retry = expectSuccess<{ turn: { outcome: string } }>(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "explicit new input after reconciliation",
        }),
      );
      expect(retry.turn.outcome).toBe("completed");
      expect(prompts).toEqual(["possibly delivered", "explicit new input after reconciliation"]);
    } finally {
      await commander.close();
    }
  });

  it("publishes committed events despite client callback failures and rolls back failed prepare writes", async () => {
    const home = newHome();
    let calls = 0;
    const commander = openCommander({
      home,
      providers: providers(async (input) => {
        calls += 1;
        await input.onEvent({ type: "text_delta", text: "durable despite callback failure" });
        await input.onEvent({ type: "result", status: "success" });
        return {
          provider: input.provider,
          outcome: "completed",
          exitCode: 0,
          evidence: "provider_result",
        };
      }),
    });

    try {
      const { taskId } = await createProjectTask(commander);
      const command = {
        type: "turns.start",
        taskId,
        provider: "codex",
        prompt: "callback failure",
      } as const;
      const completed = expectSuccess<{ turn: { outcome: string } }>(
        await commander.dispatch(command, {
          requestId: "callback-failure",
          onEvent: () => {
            throw new Error("client disconnected");
          },
        }),
      );
      expect(completed.turn.outcome).toBe("completed");
      const events = expectSuccess<{ events: Array<{ kind: string }> }>(
        await commander.dispatch({ type: "events.get", taskId }),
      );
      expect(events.events.map((event) => event.kind)).toContain("turn.text.delta");
      const duplicate = await commander.dispatch(command, { requestId: "callback-failure" });
      expect(duplicate.ok).toBe(true);
      expect(calls).toBe(1);

      const db = database(home);
      try {
        db.exec(`CREATE TRIGGER reject_prepared_event BEFORE INSERT ON events
          WHEN NEW.kind = 'turn.prepared' BEGIN SELECT RAISE(ABORT, 'fixture storage failure'); END`);
      } finally {
        db.close();
      }
      const failedWrite = await commander.dispatch(
        {
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "must not dispatch without durable receipt",
        },
        { requestId: "failed-prepared-write" },
      );
      expectError(failedWrite, "COMMAND_FAILED");
      expect(calls).toBe(1);

      const inspect = database(home);
      try {
        expect(
          inspect
            .prepare("SELECT count(*) AS count FROM turns WHERE request_id='failed-prepared-write'")
            .get(),
        ).toMatchObject({ count: 0 });
        expect(
          inspect
            .prepare(
              "SELECT count(*) AS count FROM messages WHERE content='must not dispatch without durable receipt'",
            )
            .get(),
        ).toMatchObject({ count: 0 });
        inspect.exec("DROP TRIGGER reject_prepared_event");
      } finally {
        inspect.close();
      }
      const retry = await commander.dispatch(
        {
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "must not dispatch without durable receipt",
        },
        { requestId: "failed-prepared-write" },
      );
      expect(retry.ok).toBe(true);
      expect(calls).toBe(2);
    } finally {
      await commander.close();
    }
  });

  it("turns stream storage failures into uncertainty and requires a human resolution before another send", async () => {
    const home = newHome();
    let calls = 0;
    const commander = openCommander({
      home,
      providers: providers(async (input) => {
        calls += 1;
        if (calls === 1) await input.onEvent({ type: "text_delta", text: "not committed" });
        return {
          provider: input.provider,
          outcome: "completed",
          exitCode: 0,
          evidence: "provider_result",
        };
      }),
    });

    try {
      const { taskId } = await createProjectTask(commander);
      const db = database(home);
      try {
        db.exec(`CREATE TRIGGER reject_delta_event BEFORE INSERT ON events
          WHEN NEW.kind = 'turn.text.delta' BEGIN SELECT RAISE(ABORT, 'fixture stream storage failure'); END`);
      } finally {
        db.close();
      }

      const started = expectSuccess<{
        turn: { id: string; deliveryState: string; outcome: string };
      }>(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "stream with storage fault",
        }),
      );
      expect(started.turn).toMatchObject({ deliveryState: "delivered", outcome: "uncertain" });
      const messages = expectSuccess<{ messages: Array<{ role: string; content: string }> }>(
        await commander.dispatch({ type: "history.get", taskId }),
      );
      expect(messages.messages.map((message) => message.role)).toEqual(["user"]);
      const events = expectSuccess<{ events: Array<{ kind: string }> }>(
        await commander.dispatch({ type: "events.get", taskId }),
      );
      expect(events.events.map((event) => event.kind)).not.toContain("turn.text.delta");

      expectError(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "do not blindly resend",
        }),
        "RECONCILIATION_REQUIRED",
      );
      expect(calls).toBe(1);

      const reconciliation = expectSuccess<{ turn: { deliveryState: string } }>(
        await commander.dispatch({
          type: "turns.reconcile",
          turnId: started.turn.id,
          resolution: "delivered",
          evidence: "A provider delta callback was observed before the local write failed.",
        }),
      );
      expect(reconciliation.turn.deliveryState).toBe("delivered");
      expect(await commander.dispatch({ type: "tasks.get", taskId })).toMatchObject({
        value: { turns: [{ id: started.turn.id, reconciledAsDelivered: true }] },
      });
      expectError(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "fresh start after delivered reconciliation",
        }),
        "RESUME_OR_HANDOFF_REQUIRED",
      );
      expect(calls).toBe(1);
      const handoff = expectSuccess<{ turn: { outcome: string } }>(
        await commander.dispatch({
          type: "turns.handoff",
          sourceTurnId: started.turn.id,
          provider: "claude",
          prompt: "Inspect prior delivery and continue",
        }),
      );
      expect(handoff.turn.outcome).toBe("completed");
      expectSuccess(
        await commander.dispatch({
          type: "turns.start",
          taskId,
          provider: "claude",
          prompt: "A new, independent request",
        }),
      );
      expect(calls).toBe(3);
    } finally {
      await commander.close();
    }
  });

  it("shares one root across chats and stops only the requested turn until the last chat exits", async () => {
    const home = newHome();
    const signals = new Map<string, AbortSignal>();
    const api = providers(async ({ prompt, signal, provider }) => {
      signals.set(prompt, signal);
      if (!signal.aborted)
        await new Promise<void>((done) =>
          signal.addEventListener("abort", () => done(), { once: true }),
        );
      return { provider, outcome: "cancelled", evidence: "signal" };
    });
    const primary = openCommander({ home, providers: api });
    const peer = openCommander({ home, providers: api });
    try {
      const { projectId, taskId: reader } = await createProjectTask(primary);
      const createWriter = async (title: string) =>
        expectSuccess<{ task: { id: string } }>(
          await primary.dispatch({
            type: "tasks.create",
            projectId,
            title,
            permissionProfile: "workspace-write",
          }),
        ).task.id;
      const first = await createWriter("First");
      const second = await createWriter("Second");
      const start = (taskId: string, client = primary) =>
        client.dispatch(
          { type: "turns.start", taskId, prompt: taskId, provider: "codex" },
          {
            signal: taskId === reader ? cancel.signal : undefined,
            onEvent: (event) => {
              if (event.type === "turn.prepared" && event.taskId === first)
                firstTurn = event.turnId;
            },
          },
        );
      let firstTurn = "";
      const cancel = new AbortController();
      const writing = start(first);
      const reading = start(reader);
      await waitFor(() => signals.size === 2);
      expectError(await start(reader), "PROJECT_BUSY");
      expectError(await start(second), "PROJECT_BUSY");
      expectError(await start(second, peer), "PROJECT_BUSY");
      expect(await peer.dispatch({ type: "turns.stop", turnId: firstTurn })).toMatchObject({
        ok: true,
        value: { stopRequested: true },
      });
      expect(await writing).toMatchObject({ ok: true, value: { turn: { outcome: "cancelled" } } });
      expect(signals.get(reader)?.aborted).toBe(false);
      expectError(await start(second, peer), "PROJECT_BUSY");
      const rename = { type: "projects.update", projectId, name: "Renamed" } as const;
      expectError(await primary.dispatch(rename), "PROJECT_BUSY");
      cancel.abort();
      expect(await reading).toMatchObject({ ok: true, value: { turn: { outcome: "cancelled" } } });
      expectSuccess(await peer.dispatch(rename));
    } finally {
      await peer.close();
      await primary.close();
    }
  });

  it("targets cross-client Stop and caller cancellation to only the selected turn", async () => {
    const home = newHome();
    const providerSignals = new Map<string, AbortSignal>();
    const activeTurns = new Map<string, string>();
    const primary = openCommander({
      home,
      providers: providers(async (input) => {
        providerSignals.set(input.prompt, input.signal);
        await new Promise<void>((resolveAbort) => {
          if (input.signal.aborted) resolveAbort();
          else input.signal.addEventListener("abort", () => resolveAbort(), { once: true });
        });
        return { provider: input.provider, outcome: "cancelled", evidence: "signal" };
      }),
    });
    const secondClient = openCommander({ home });

    try {
      const first = await createProjectTask(primary, "First project");
      const second = await createProjectTask(primary, "Second project");
      const firstAbort = new AbortController();
      const firstDispatch = primary.dispatch(
        {
          type: "turns.start",
          taskId: first.taskId,
          provider: "codex",
          prompt: "cancel this task",
        },
        {
          signal: firstAbort.signal,
          onEvent: (event) => {
            if (event.type === "turn.prepared") activeTurns.set(event.taskId, event.turnId);
          },
        },
      );
      await waitFor(() => providerSignals.get("cancel this task")?.aborted === false);
      const secondDispatch = primary.dispatch(
        {
          type: "turns.start",
          taskId: second.taskId,
          provider: "codex",
          prompt: "stop this task from another client",
        },
        {
          onEvent: (event) => {
            if (event.type === "turn.prepared") activeTurns.set(event.taskId, event.turnId);
          },
        },
      );
      await waitFor(
        () => providerSignals.get("stop this task from another client")?.aborted === false,
      );

      firstAbort.abort();
      await waitFor(() => providerSignals.get("cancel this task")?.aborted === true);
      expect(providerSignals.get("stop this task from another client")?.aborted).toBe(false);

      const stop = await secondClient.dispatch({
        type: "turns.stop",
        turnId: activeTurns.get(second.taskId)!,
      });
      expect(stop).toMatchObject({ ok: true, value: { stopRequested: true } });
      await waitFor(
        () => providerSignals.get("stop this task from another client")?.aborted === true,
      );

      const [firstResult, secondResult] = await Promise.all([firstDispatch, secondDispatch]);
      expect(firstResult).toMatchObject({ ok: true, value: { turn: { outcome: "cancelled" } } });
      expect(secondResult).toMatchObject({ ok: true, value: { turn: { outcome: "cancelled" } } });
    } finally {
      await secondClient.close();
      await primary.close();
    }
  });

  it("recovers a dead owner as uncertain after restart without replaying the prompt", async () => {
    const home = newHome();
    const setup = openCommander({ home });
    let taskId = "";
    try {
      ({ taskId } = await createProjectTask(setup));
    } finally {
      await setup.close();
    }

    const dispatcherUrl = pathToFileURL(resolve("apps/commander/src/dispatcher.ts")).href;
    const childScript = `
      const { openCommander } = await import(${JSON.stringify(dispatcherUrl)});
      const home = process.argv[1];
      const taskId = process.argv[2];
      const commander = openCommander({
        home,
        providers: {
          probeProvider: async (provider) => ({
            provider, installed: true, authentication: "authenticated", models: [],
            capabilities: { start: true, resume: true, stop: true, usage: false, fullAccess: false },
          }),
          runProvider: async () => {
            setInterval(() => {}, 1000);
            process.stdout.write("PROVIDER_ENTERED\\n");
            return await new Promise(() => {});
          },
        },
      });
      await commander.dispatch({ type: "turns.start", taskId, provider: "codex", prompt: "crash window prompt" });
    `;
    const child = spawnProcess(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", childScript, home, taskId],
      {
        cwd: process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
        requireExecutable: true,
      },
    );
    child.stdin.end();
    await waitForOutput(child, "PROVIDER_ENTERED");
    child.kill("SIGKILL");
    await waitForExit(child);

    let replayCalls = 0;
    const restarted = openCommander({
      home,
      providers: providers(async (input) => {
        replayCalls += 1;
        return {
          provider: input.provider,
          outcome: "completed",
          exitCode: 0,
          evidence: "provider_result",
        };
      }),
    });
    try {
      const task = expectSuccess<{
        turns: Array<{ id: string; deliveryState: string; outcome: string }>;
      }>(await restarted.dispatch({ type: "tasks.get", taskId }));
      expect(task.turns).toHaveLength(1);
      expect(task.turns[0]).toMatchObject({ deliveryState: "uncertain", outcome: "uncertain" });
      const events = expectSuccess<{ events: Array<{ kind: string; payload: unknown }> }>(
        await restarted.dispatch({ type: "events.get", taskId }),
      );
      expect(events.events.some((event) => event.kind === "turn.recovered")).toBe(true);
      expectError(
        await restarted.dispatch({
          type: "turns.start",
          taskId,
          provider: "codex",
          prompt: "automatic retry must be blocked",
        }),
        "RECONCILIATION_REQUIRED",
      );
      expect(replayCalls).toBe(0);
    } finally {
      await restarted.close();
    }
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  throw new Error("Timed out waiting for Commander lifecycle state.");
}
