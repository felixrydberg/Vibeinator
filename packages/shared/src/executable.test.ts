import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { executableCandidates, resolveProviderExecutable, resolveExecutable } from "./executable";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "synara-executable-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("executable resolution", () => {
  it.each(["absolute", "relative", "normalized", "case-folded", "default cwd"])(
    "filters the launch cwd from Windows PATH candidates (%s)",
    (kind) => {
      const cwd = makeTempDir();
      const bin = makeTempDir();
      const local = join(cwd, "tool.CMD");
      const expected = join(bin, "tool.CMD");
      writeFileSync(local, "@echo off\r\n");
      writeFileSync(expected, "@echo off\r\n");
      const entry =
        kind === "relative"
          ? "."
          : kind === "normalized"
            ? `${cwd}/.`
            : kind === "case-folded"
              ? `${cwd.toUpperCase()}/`
              : cwd;
      if (kind === "default cwd") vi.spyOn(process, "cwd").mockReturnValue(cwd);
      const options = {
        platform: "win32" as const,
        ...(kind === "default cwd" ? {} : { cwd }),
        env: { PATH: `${entry};${bin}`, PATHEXT: ".CMD" },
      };
      expect(
        [...executableCandidates("tool", options)].every(
          (candidate) => candidate.directory === bin,
        ),
      ).toBe(true);
      expect(resolveExecutable("tool", options)).toBe(expected);
    },
  );

  it("preserves an explicitly qualified Windows command in the launch cwd", () => {
    const cwd = makeTempDir();
    const command = join(cwd, "tool");
    writeFileSync(`${command}.CMD`, "@echo off\r\n");
    const options = { platform: "win32" as const, cwd, env: { PATH: cwd, PATHEXT: ".CMD" } };
    expect(resolveExecutable(command, options)).toBe(`${command}.CMD`);
  });

  it("retains explicit cwd entries in POSIX PATH lookup", () => {
    expect([
      ...executableCandidates("tool", {
        platform: "linux",
        cwd: "/working",
        env: { PATH: "/working" },
      }),
    ]).toEqual([{ directory: "/working", path: join("/working", "tool") }]);
  });

  it("resolves provider bare names only from absolute PATH entries outside the project", () => {
    const cwd = makeTempDir();
    const external = makeTempDir();
    const executable = join(external, process.platform === "win32" ? "provider.CMD" : "provider");
    writeFileSync(executable, process.platform === "win32" ? "@echo off\r\n" : "", { mode: 0o755 });
    if (process.platform !== "win32") chmodSync(executable, 0o755);
    const options = {
      platform: process.platform,
      cwd,
      env: { PATH: [cwd, ".", relative(cwd, external), external].join(delimiter), PATHEXT: ".CMD" },
    } as const;

    expect(resolveProviderExecutable("provider", options)).toBe(executable);
    expect(resolveProviderExecutable(executable, options)).toBe(executable);
  });

  it("matches resolveExecutable across PATH order, PATHEXT, and missing entries", () => {
    const first = makeTempDir();
    const second = makeTempDir();
    writeFileSync(join(first, "tool.cmd"), "");
    writeFileSync(join(second, "tool.exe"), "");
    writeFileSync(join(second, "other.CMD"), "");
    writeFileSync(join(second, "bare"), "");
    mkdirSync(join(second, "folder.exe"));
    const env = {
      PATH: [join(first, "missing"), first, second].join(";"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
    };
    const options = { platform: "win32" as const, env };
    // Exact casing of the hit depends on the host filesystem's case sensitivity.
    expect(resolveExecutable("tool", options)?.toLowerCase()).toBe(
      join(first, "tool.cmd").toLowerCase(),
    );
    expect(resolveExecutable("other", options)?.toLowerCase()).toBe(
      join(second, "other.cmd").toLowerCase(),
    );
    expect(resolveExecutable("bare", options)).toBeNull();
    expect(resolveExecutable("folder", options)).toBeNull();
    expect(resolveExecutable("absent", options)).toBeNull();
    expect(resolveExecutable("tool.exe", options)?.toLowerCase()).toBe(
      join(second, "tool.exe").toLowerCase(),
    );
  });

  const posixOnly = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);

  posixOnly("honors the executable bit on POSIX", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "runnable"), "", { mode: 0o755 });
    writeFileSync(join(dir, "plain"), "", { mode: 0o644 });
    const options = { platform: "linux" as const, env: { PATH: dir } };
    expect(resolveExecutable("runnable", options)).toBe(join(dir, "runnable"));
    expect(resolveExecutable("plain", options)).toBeNull();
  });
});
