import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseCliInput } from "./cli.ts";
import { openCommander } from "./dispatcher.ts";
import { runCommand } from "./providers/index.ts";
import { parseGitHubRepo } from "../../../packages/contracts/src/commander.ts";

vi.mock("./providers/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/index.ts")>()),
  runCommand: vi.fn(),
}));

it.each([
  "../demo",
  "owner/..",
  "owner/repo;echo",
  "https://example.org/o/r",
  "--flag/name",
  "https://token@github.com/o/r",
  "a/b/issues",
])("rejects unsafe repository %s", (repo) => {
  expect(() => parseGitHubRepo(repo)).toThrow();
});

it("persists a link, reads only sanitized issues and unlinks without changing project history", async () => {
  const home = mkdtempSync(join(tmpdir(), "commander-github-"));
  let commander = openCommander({ home });
  try {
    const cli = async (...args: string[]) =>
      (await parseCliInput(["project", ...args], async () => "")).command;
    const unsafe = await commander.dispatch(
      await cli("create", ".", "--github", "demo/ghp_012345678901234567890123"),
    );
    expect(unsafe.ok).toBe(false);
    const created = await commander.dispatch(
      await cli("create", ".", "--github", "https://github.com/acme/demo.git", "--name", "Demo"),
    );
    if (!created.ok || !("project" in created.value)) throw Error("project creation failed");
    const projectId = created.value.project.id;
    await commander.close();
    commander = openCommander({ home });
    const read = () => commander.dispatch({ type: "projects.issues", projectId });
    vi.mocked(runCommand).mockResolvedValueOnce({
      error: undefined,
      status: 0,
      stderr: "",
      stdout: JSON.stringify([
        { number: 42, title: "Crash", body: "Bearer secret", extra: "private" },
      ]),
    });
    expect(await read()).toMatchObject({
      ok: true,
      value: {
        githubRepo: "acme/demo",
        issues: [{ number: 42, title: "Crash", body: "[redacted]" }],
      },
    });
    vi.mocked(runCommand).mockResolvedValueOnce({
      error: undefined,
      status: 1,
      stderr: "private error",
      stdout: "",
    });
    const failure = await read();
    expect(failure).toMatchObject({ ok: false, error: { code: "GITHUB_UNAVAILABLE" } });
    expect(JSON.stringify(failure)).not.toContain("private error");
    expect(await commander.dispatch(await cli("update", projectId, "--github", "-"))).toMatchObject(
      { ok: true, value: { project: { name: "Demo" } } },
    );
    expect(await read()).toMatchObject({ ok: false, error: { code: "NO_REPOSITORY" } });
    expect(runCommand).toHaveBeenCalledTimes(2);
  } finally {
    await commander.close();
    rmSync(home, { recursive: true, force: true });
  }
});
