import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import { mcpToolResultJson } from "./protocol.ts";
import { makeVibeFacadeTools } from "./vibeTools.ts";
import type { ToolContext, ToolEntry } from "./toolRuntime.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProjectId, ThreadId, type ProjectReadFileResult } from "@synara/contracts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { NativeArchiveRepository } from "../persistence/Services/NativeArchive.ts";
import { NativeArchiveRepositoryLive } from "../persistence/Layers/NativeArchive.ts";
import { ProjectHistoryRepository } from "../persistence/Services/ProjectHistory.ts";
import { ProjectHistoryRepositoryLive } from "../persistence/Layers/ProjectHistory.ts";
import { makeHistoryTools } from "./historyTools.ts";

const context = {
  callerThreadId: "facade-thread",
  callerCapabilities: new Set(["thread:read", "browser:control"]),
  assertCallerTurnActive: () => Effect.void,
} as unknown as ToolContext;
const entry = (name: string, value: unknown, requiresActiveTurn = false): ToolEntry => ({
  requiredCapability: name.startsWith("browser_") ? "browser:control" : "thread:read",
  definition: { name, description: name, inputSchema: { type: "object" } },
  handler: vi.fn(() => Effect.succeed(mcpToolResultJson(value))),
  ...(requiresActiveTurn ? { requiresActiveTurn: true } : {}),
});
const workspaceFileSystem = {
  readFile: (input: { cwd: string; relativePath: string }) =>
    Effect.promise(
      async (): Promise<ProjectReadFileResult> => ({
        relativePath: input.relativePath,
        contents: await readFile(join(input.cwd, input.relativePath), "utf8"),
        truncated: false,
        version: null,
        encoding: "utf8" as const,
        lineEnding: null,
      }),
    ),
  writeFile: () => Effect.die("unused in facade tests"),
};

describe("vibe facade tools", () => {
  it("keeps retrieval metadata inside the byte budget for small arrays", async () => {
    const root = await mkdtemp(join(tmpdir(), "vibe-facade-git-root-"));
    await mkdir(join(root, ".git"));
    const tools = makeVibeFacadeTools({
      git: {
        execute: () => Effect.succeed({ stdout: `${root}\n` } as never),
        statusDetails: () => Effect.succeed(["status"] as never),
      } as never,
      historyTools: [],
      browserTools: [],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(root),
      captureOutput: () =>
        Effect.succeed({
          threadId: "thread",
          sourceKind: "payload" as const,
          sourceId: "payload",
          sourceVersion: "version",
        }),
    });
    const result = await Effect.runPromise(tools[1]!.handler({ operation: "status" }, context));
    const text = result.content[0];
    expect(text?.type).toBe("text");
    const parsed = JSON.parse(text?.type === "text" ? text.text : "{}");
    expect(parsed.value).toEqual(["status"]);
    expect(parsed.source.sourceId).toBe("payload");
    expect(Buffer.byteLength(text?.type === "text" ? text.text : "", "utf8")).toBeLessThanOrEqual(
      12_000,
    );
  });

  it("fails closed when the workspace service is not injected", async () => {
    const root = await mkdtemp(join(tmpdir(), "vibe-facade-no-workspace-"));
    const tools = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [],
      browserTools: [],
      resolveWorkspaceRoot: () => Effect.succeed(root),
      captureOutput: () => Effect.succeed(null),
    });
    const result = await Effect.runPromise(
      tools[0]!.handler({ operation: "read", path: "missing.txt" }, context),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain(
      "Workspace file service is unavailable",
    );
  });

  it("routes explicit and unambiguous intents while preserving caller arguments", async () => {
    const search = entry("synara_search_history", { matches: [] });
    const tools = makeVibeFacadeTools({
      git: { statusDetails: vi.fn(), readWorkingTreePatch: vi.fn() } as never,
      historyTools: [search],
      browserTools: [],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(null),
      captureOutput: () =>
        Effect.succeed({
          threadId: "thread",
          sourceKind: "payload",
          sourceId: "payload",
          sourceVersion: "version",
        }),
    });

    const explicit = await Effect.runPromise(
      tools[2]!.handler({ operation: "search", query: "needle", intent: "ignored" }, context),
    );
    expect(explicit.isError).not.toBe(true);
    expect(search.handler).toHaveBeenCalledWith({ query: "needle" }, context);

    const intent = await Effect.runPromise(
      tools[2]!.handler({ intent: "find matching events" }, context),
    );
    expect(intent.isError).not.toBe(true);
    expect(search.handler).toHaveBeenCalledTimes(2);
  });

  it("requires Clef to agree with the sole deterministic intent", async () => {
    const navigate = entry("browser_navigate", { ok: true });
    const tools = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [],
      browserTools: [navigate],
      routeIntent: () => Effect.succeed("navigate"),
      resolveWorkspaceRoot: () => Effect.succeed(null),
    });
    const result = await Effect.runPromise(
      tools[3]!.handler({ intent: "inspect https://example.test" }, context),
    );
    expect(result.isError).toBe(true);
    expect(navigate.handler).not.toHaveBeenCalled();
  });

  it("keeps the deterministic operation when Clef is unavailable", async () => {
    const search = entry("synara_search_history", { matches: [] });
    const result = await Effect.runPromise(
      makeVibeFacadeTools({
        git: {} as never,
        historyTools: [search],
        browserTools: [],
        routeIntent: () => Effect.succeed(null),
        resolveWorkspaceRoot: () => Effect.succeed(null),
      })[2]!.handler({ intent: "find matching events" }, context),
    );
    expect(result.isError).not.toBe(true);
    expect(search.handler).toHaveBeenCalledTimes(1);
  });

  it("rejects oversized intents at runtime with a bounded error", async () => {
    const result = await Effect.runPromise(
      makeVibeFacadeTools({
        git: {} as never,
        historyTools: [],
        browserTools: [],
        resolveWorkspaceRoot: () => Effect.succeed(null),
      })[0]!.handler({ intent: "x".repeat(10_000) }, context),
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(result.isError).toBe(true);
    expect(text).toContain("Intent exceeds the maximum length");
    expect(text.length).toBeLessThanOrEqual(2_000);
  });

  it("rejects unknown repository scopes before Git or durable capture", async () => {
    const status = vi.fn(() => Effect.succeed({ isRepo: true } as never));
    const capture = vi.fn(() => Effect.succeed(null));
    const root = await mkdtemp(join(tmpdir(), "vibe-facade-unknown-scope-"));
    const result = await Effect.runPromise(
      makeVibeFacadeTools({
        git: { statusDetails: status } as never,
        historyTools: [],
        browserTools: [],
        resolveWorkspaceRoot: () => Effect.succeed(root),
        captureOutput: capture,
      })[1]!.handler({ operation: "status", scope: "not-a-scope" }, context),
    );
    expect(result.isError).toBe(true);
    expect(status).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("rejects a workspace nested in actual Git roots before status or capture", async () => {
    const outer = await mkdtemp(join(tmpdir(), "vibe-facade-outer-git-"));
    const nested = join(outer, "nested");
    await mkdir(nested);
    execFileSync("git", ["init", "--quiet"], { cwd: outer, stdio: "ignore" });
    const reportedRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: nested,
      encoding: "utf8",
    });
    const status = vi.fn(() => Effect.succeed({ isRepo: true } as never));
    const capture = vi.fn(() => Effect.succeed(null));
    const result = await Effect.runPromise(
      makeVibeFacadeTools({
        git: {
          execute: () => Effect.succeed({ stdout: reportedRoot } as never),
          statusDetails: status,
        } as never,
        historyTools: [],
        browserTools: [],
        resolveWorkspaceRoot: () => Effect.succeed(nested),
        captureOutput: capture,
      })[1]!.handler({ operation: "status" }, context),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain(
      "must be its own Git root",
    );
    expect(status).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("clarifies ambiguous or unsupported routing without calling a service", async () => {
    const search = entry("synara_search_history", { matches: [] });
    const tools = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [search],
      browserTools: [],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(null),
    });
    const result = await Effect.runPromise(
      tools[2]!.handler({ intent: "read and search history" }, context),
    );
    expect(result.isError).toBe(true);
    expect(search.handler).not.toHaveBeenCalled();
  });

  it("enforces workspace containment and bounds large file results", async () => {
    const root = await mkdtemp(join(tmpdir(), "vibe-facade-"));
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "large.txt"), "x".repeat(20_000));
    const outside = await mkdtemp(join(tmpdir(), "vibe-facade-outside-"));
    await writeFile(join(outside, "secret.txt"), "outside");
    await symlink(
      outside,
      join(root, "nested", "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const tools = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [],
      browserTools: [],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(root),
      captureOutput: () =>
        Effect.succeed({
          threadId: "thread",
          sourceKind: "payload",
          sourceId: "payload",
          sourceVersion: "version",
        }),
    });
    const large = await Effect.runPromise(
      tools[0]!.handler({ operation: "read", path: "nested/large.txt" }, context),
    );
    const largeText = large.content[0]!.type === "text" ? large.content[0]!.text : "{}";
    const largeJson = JSON.parse(largeText);
    expect(largeJson.truncated).toBe(true);
    expect(largeJson.omissions.retrieve).toBeDefined();
    const resumed = await Effect.runPromise(
      tools[0]!.handler(
        { operation: "read", path: "nested/large.txt", byteOffset: 11_700 },
        context,
      ),
    );
    const resumedText = resumed.content[0]!.type === "text" ? resumed.content[0]!.text : "{}";
    expect(JSON.parse(resumedText).content).toContain("x");

    const escape = await Effect.runPromise(
      tools[0]!.handler({ operation: "read", path: "../outside" }, context),
    );
    expect(escape.isError).toBe(true);
    const symlinkEscape = await Effect.runPromise(
      tools[0]!.handler({ operation: "read", path: "nested/link/secret.txt" }, context),
    );
    expect(symlinkEscape.isError).toBe(true);
  });

  it("keeps browser approval/turn metadata on the facade entry", () => {
    const browser = entry("browser_navigate", { ok: true });
    const facade = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [],
      browserTools: [browser],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(null),
    }).at(-1)!;
    expect(facade.requiredCapability).toBe("browser:control");
    expect(facade.requiresActiveTurn).toBe(true);
    expect(facade.definition.annotations?.readOnlyHint).not.toBe(true);
  });

  it("rechecks delegated browser capability before invoking the native handler", async () => {
    const browser = entry("browser_navigate", { ok: true });
    const facade = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [],
      browserTools: [browser],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(null),
    }).at(-1)!;
    const deniedContext = { ...context, callerCapabilities: new Set() } as unknown as ToolContext;
    const result = await Effect.runPromise(
      facade.handler({ operation: "navigate", url: "https://example.test" }, deniedContext),
    );
    expect(result.isError).toBe(true);
    expect(browser.handler).not.toHaveBeenCalled();
  });

  it("keeps inactive-turn authority errors free of post-dispatch commitment wording", async () => {
    const browser = entry("browser_navigate", { ok: true }, true);
    const inactiveContext = {
      ...context,
      assertCallerTurnActive: () => Effect.fail(new Error("turn is inactive")),
    } as unknown as ToolContext;
    const result = await Effect.runPromise(
      makeVibeFacadeTools({
        git: {} as never,
        historyTools: [],
        browserTools: [browser],
        captureOutput: () => Effect.fail(new Error("archive unavailable")),
        resolveWorkspaceRoot: () => Effect.succeed(null),
      })[3]!.handler({ operation: "navigate", url: "https://example.test" }, inactiveContext),
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("turn is inactive");
    expect(text).not.toContain("may have committed");
    expect(browser.handler).not.toHaveBeenCalled();
  });

  it("marks only post-dispatch browser capture failures as potentially committed", async () => {
    const browser = entry("browser_navigate", { ok: true });
    const result = await Effect.runPromise(
      makeVibeFacadeTools({
        git: {} as never,
        historyTools: [],
        browserTools: [browser],
        captureOutput: () => Effect.fail(new Error("archive unavailable")),
        resolveWorkspaceRoot: () => Effect.succeed(null),
      })[3]!.handler({ operation: "navigate", url: "https://example.test" }, context),
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(text).toContain("may have committed");
    expect(text).toContain("archive unavailable");
    expect(browser.handler).toHaveBeenCalledTimes(1);
  });

  it("fails closed when durable output capture fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "vibe-facade-archive-failure-"));
    await writeFile(join(root, "unicode.txt"), "prefix🙂suffix");
    const tools = makeVibeFacadeTools({
      git: {} as never,
      historyTools: [],
      browserTools: [],
      workspaceFileSystem,
      resolveWorkspaceRoot: () => Effect.succeed(root),
      captureOutput: () => Effect.fail(new Error("archive unavailable")),
    });
    const result = await Effect.runPromise(
      tools[0]!.handler({ operation: "read", path: "unicode.txt" }, context),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.type).toBe("text");
    expect(result.content[0]!.type === "text" ? result.content[0]!.text : "").toContain(
      "archive unavailable",
    );
  });

  it("round-trips bounded Unicode output through real NativeArchive and ProjectHistory", async () => {
    const root = await mkdtemp(join(tmpdir(), "vibe-facade-archive-roundtrip-"));
    await writeFile(join(root, "unicode.txt"), "🙂".repeat(10_000));
    const threadId = ThreadId.makeUnsafe("facade-thread");
    const projectId = ProjectId.makeUnsafe("facade-project");
    let originalValue: unknown;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO projection_projects(project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Facade', ${root}, '[]', '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z')`;
        yield* sql`INSERT INTO projection_threads(thread_id, project_id, title, created_at, updated_at)
          VALUES (${threadId}, ${projectId}, 'Facade', '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z')`;
        const archive = yield* NativeArchiveRepository;
        const history = yield* ProjectHistoryRepository;
        const tools = makeVibeFacadeTools({
          git: {} as never,
          historyTools: makeHistoryTools(history),
          browserTools: [],
          workspaceFileSystem,
          resolveWorkspaceRoot: () => Effect.succeed(root),
          captureOutput: (_context, value) => {
            originalValue = value;
            return archive
              .appendPayload({
                projectId,
                threadId,
                payloadKey: "vibe-facade-test",
                content: { encoding: "utf8-json", text: JSON.stringify(value) },
              })
              .pipe(
                Effect.map((descriptor) => ({
                  threadId,
                  sourceKind: "payload" as const,
                  sourceId: descriptor.payloadId,
                  sourceVersion: descriptor.sha256,
                })),
              );
          },
        });
        const response = yield* tools[0]!.handler(
          { operation: "read", path: "unicode.txt" },
          context,
        );
        const text = response.content[0]!.type === "text" ? response.content[0]!.text : "{}";
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(12_000);
        const envelope = JSON.parse(text);
        expect(envelope.preview.length).toBeGreaterThan(0);
        const retrieval = envelope.omissions.retrieve.arguments;
        const pages: string[] = [];
        const readFacadePage = (input: Record<string, unknown>) =>
          Effect.gen(function* () {
            const pageResult = yield* tools[2]!.handler({ operation: "read", ...input }, {
              ...context,
              callerThreadId: threadId,
            } as ToolContext);
            const pageText = pageResult.content[0];
            if (pageText?.type !== "text") throw new Error("History facade returned no text page");
            return JSON.parse(pageText.text) as {
              text: string;
              nextByteOffset: number | null;
              nextCursor: string | null;
            };
          });
        let page = yield* readFacadePage(retrieval);
        pages.push(page.text);
        while (page.nextByteOffset !== null) {
          page = yield* readFacadePage({
            ...retrieval,
            byteOffset: page.nextByteOffset,
          });
          pages.push(page.text);
        }
        return { envelope, pages };
      }).pipe(
        Effect.provide(ProjectHistoryRepositoryLive),
        Effect.provide(NativeArchiveRepositoryLive),
        Effect.provide(NodeSqliteClient.layerMemory()),
      ),
    );
    expect(result.envelope.truncated).toBe(true);
    expect(result.envelope.preview + result.pages.join("")).toBe(JSON.stringify(originalValue));
  });
});
