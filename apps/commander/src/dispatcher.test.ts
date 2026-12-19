import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openCommander } from "./dispatcher.ts";

describe("Commander dispatcher", () => {
  let home: string | undefined;
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it("keeps pstack opt-in per project across restarts and checks creation retries", async () => {
    home = mkdtempSync(join(tmpdir(), "commander-pstack-project-"));
    const commander = openCommander({ home });
    const create = { type: "projects.create", rootPath: process.cwd() } as const;
    const options = { requestId: "enabled" };
    try {
      expect(await commander.dispatch(create)).toMatchObject({
        ok: true,
        value: { project: { pstackEnabled: false } },
      });
      expect(await commander.dispatch({ ...create, pstackEnabled: true }, options)).toMatchObject({
        ok: true,
        value: { project: { pstackEnabled: true } },
      });
      expect(await commander.dispatch(create, options)).toMatchObject({
        ok: false,
        error: { code: "IDEMPOTENCY_CONFLICT" },
      });
    } finally {
      await commander.close();
    }
    const reopened = openCommander({ home });
    try {
      expect(await reopened.dispatch({ type: "projects.list" })).toMatchObject({
        ok: true,
        value: {
          projects: expect.arrayContaining([
            expect.objectContaining({ pstackEnabled: true }),
            expect.objectContaining({ pstackEnabled: false }),
          ]),
        },
      });
    } finally {
      await reopened.close();
    }
  });

  it("persists projects, tasks, complete messages, and committed events for later reads", async () => {
    home = mkdtempSync(join(tmpdir(), "commander-dispatch-test-"));
    const commander = openCommander({ home });
    try {
      const project = await commander.dispatch({
        type: "projects.create",
        rootPath: process.cwd(),
        name: "Fixture",
      });
      expect(project.ok).toBe(true);
      const projectId = (project as { value: { project: { id: string } } }).value.project.id;
      const task = await commander.dispatch({
        type: "tasks.create",
        projectId,
        title: "Persist history",
      });
      expect(task.ok).toBe(true);
      const taskId = (task as { value: { task: { id: string } } }).value.task.id;
      const messages = await commander.dispatch({ type: "history.get", taskId });
      expect(messages).toMatchObject({ ok: true, value: { messages: [] } });
      const events = await commander.dispatch({ type: "events.get", taskId });
      expect(events).toMatchObject({ ok: true, value: { events: expect.any(Array) } });
    } finally {
      await commander.close();
    }
  });

  it("validates configured executables before saving and keeps missing absolute paths editable", async () => {
    home = mkdtempSync(join(tmpdir(), "commander-dispatch-config-test-"));
    const missingExecutable = join(tmpdir(), "commander missing provider", "codex.exe");
    const probeCalls: Array<string | undefined> = [];
    const commander = openCommander({
      home,
      providers: {
        probeProvider: async (provider, executable) => {
          probeCalls.push(executable);
          return {
            provider,
            ...(executable ? { executable } : {}),
            installed: false,
            authentication: "unknown",
            models: [],
            capabilities: {
              start: true,
              resume: false,
              stop: true,
              usage: false,
              fullAccess: false,
            },
          };
        },
      },
    });

    try {
      const configured = await commander.dispatch({
        type: "providers.configure",
        provider: "codex",
        executable: missingExecutable,
      });
      expect(configured.ok).toBe(true);

      const db = new DatabaseSync(join(home, "userdata", "commander.sqlite"));
      try {
        const savedSettings = () => {
          const result = db
            .prepare("SELECT settings_json FROM provider_configs WHERE provider=?")
            .get("codex") as { settings_json: string };
          return JSON.parse(result.settings_json) as Record<string, unknown>;
        };
        let expected = { executable: missingExecutable };
        expect(savedSettings()).toEqual(expected);

        const bareCommand = await commander.dispatch({
          type: "providers.configure",
          provider: "codex",
          executable: "codex",
        });
        expect(bareCommand.ok).toBe(true);
        expected = { executable: "codex" };
        expect(savedSettings()).toEqual(expected);

        const invalidExecutables = [
          "relative/codex.exe",
          "codex --unsafe",
          "C:codex.exe",
          "codex\u0000.exe",
          join(tmpdir(), "codex.exe --unsafe"),
          ...(process.platform === "win32" ? ["\\rooted\\codex.exe"] : []),
        ];
        for (const executable of invalidExecutables) {
          const result = await commander.dispatch({
            type: "providers.configure",
            provider: "codex",
            executable,
          });
          expect(result).toMatchObject({
            ok: false,
            error: { code: "INVALID_PROVIDER_EXECUTABLE" },
          });
          expect(savedSettings()).toEqual(expected);
        }
        expect(probeCalls).toEqual([missingExecutable, "codex"]);
      } finally {
        db.close();
      }
    } finally {
      await commander.close();
    }
  });
});
