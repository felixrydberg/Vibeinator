import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitDiff, gitSummary } from "./gitSummary.ts";
import { runGit } from "./worktree.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "commander-changes-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function git(...args: string[]) {
  const result = await runGit(root, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=.no-hooks",
    ...args,
  ]);
  expect(result.status, result.stderr).toBe(0);
}

it("reports tracked edits since HEAD only under the project and previews one literal path", async () => {
  await git("init", "-b", "main");
  const cwd = join(root, "sub");
  mkdirSync(cwd);
  const path = "a [1].txt";
  writeFileSync(join(cwd, path), "original\n");
  writeFileSync(join(cwd, "a 1.txt"), "another\n");
  writeFileSync(join(root, "outside"), "outside\n");
  await git("add", ".");
  await git("commit", "-m", "fixture");
  writeFileSync(join(cwd, path), "staged\n");
  await git("add", ".");
  writeFileSync(join(cwd, path), "staged\nunstaged\n");
  writeFileSync(join(cwd, "a 1.txt"), "different\n");
  writeFileSync(join(cwd, "new"), "content\n");
  writeFileSync(join(root, "outside"), "changed\n");
  expect(await gitSummary(cwd)).toEqual({
    available: true,
    branch: "main",
    files: [
      { path: "a 1.txt", added: 1, removed: 1, untracked: false },
      { path, added: 2, removed: 1, untracked: false },
      { path: "new", added: null, removed: null, untracked: true },
    ],
    truncated: false,
  });
  const result = await gitDiff(cwd, path);
  expect(result.patch).toContain("-original\n+staged\n+unstaged");
  expect(result.patch).not.toContain("different");
  expect(result.truncated).toBe(false);
  for (const invalid of [
    "../outside",
    "..\\outside",
    "new",
    ".",
    ":/",
    "*",
    join(root, "outside"),
  ]) {
    await expect(gitDiff(cwd, invalid)).rejects.toThrow();
  }
  await expect(gitDiff(root, "sub")).rejects.toThrow();
});

it("supports unborn repos, binary files and bounded, redacted previews", async () => {
  expect(await gitSummary(root)).toEqual({ available: false });
  await git("init", "-b", "main");
  expect(await gitSummary(root)).toMatchObject({ available: true, files: [] });
  const token = "sk-ant-fixture-credential";
  writeFileSync(join(root, "binary"), Buffer.from([0, 2]));
  writeFileSync(join(root, "file"), "first\n");
  await git("add", ".");
  writeFileSync(join(root, "file"), "first\n" + token + "\n" + "x".repeat(70_000));
  writeFileSync(join(root, token), "secret path\n");
  expect(await gitSummary(root)).toMatchObject({
    available: true,
    branch: "main",
    truncated: true,
    files: [
      { path: "binary", added: null, removed: null, untracked: false },
      { path: "file", added: 3, removed: 0, untracked: false },
    ],
  });
  const result = await gitDiff(root, "file");
  expect(result.truncated).toBe(true);
  expect(result.patch).toContain("+[redacted]");
  expect(result.patch).not.toContain(token);
});

it("disables configured helpers while collecting stats and previews", async () => {
  await git("init", "-b", "main");
  writeFileSync(join(root, "file"), "first\n");
  await git("add", ".");
  await git("commit", "-m", "fixture");
  writeFileSync(join(root, ".gitattributes"), "file filter=unsafe diff=unsafe\n");
  for (const key of [
    "core.fsmonitor",
    "filter.unsafe.clean",
    "diff.unsafe.textconv",
    "diff.external",
  ]) {
    await git("config", key, "echo called > helper-ran; cat");
  }
  writeFileSync(join(root, "file"), "changed\n");
  expect(await gitSummary(root)).toMatchObject({ available: true });
  expect((await gitDiff(root, "file")).patch).toContain("+changed");
  expect(existsSync(join(root, "helper-ran"))).toBe(false);
});
