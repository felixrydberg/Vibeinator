import { readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Effect } from "effect";

import type { GitCoreShape } from "../git/Services/GitCore.ts";
import type { WorkspaceFileSystemShape } from "../workspace/Services/WorkspaceFileSystem.ts";
import { resolveRealPathWithinRoot } from "../workspace/realPathContainment.ts";
import { mcpToolResultError, mcpToolResultJson, type McpToolCallResult } from "./protocol.ts";
import { errorText, readNumberArg, readStringArg, ToolInputError } from "./toolInput.ts";
import { READ_ONLY_TOOL_ANNOTATIONS, type ToolContext, type ToolEntry } from "./toolRuntime.ts";

export const VIBE_RESULT_CHAR_LIMIT = 12_000;
const VIBE_INTENT_CHAR_LIMIT = 1_000;
const VIBE_ERROR_CHAR_LIMIT = 2_000;

type FacadeName = "vibe.files" | "vibe.repo" | "vibe.history" | "vibe.browser";
type RetainedSource = Readonly<{
  threadId: string;
  sourceKind: "payload";
  sourceId: string;
  sourceVersion: string;
}>;

interface VibeFacadeToolsInput {
  readonly git: GitCoreShape;
  readonly historyTools: ReadonlyArray<ToolEntry>;
  readonly browserTools: ReadonlyArray<ToolEntry>;
  readonly workspaceFileSystem?: WorkspaceFileSystemShape;
  readonly resolveWorkspaceRoot: (context: ToolContext) => Effect.Effect<string | null>;
  /** Optional Clef selector supplied by a future decision layer. Never overrides explicit operations. */
  readonly routeIntent?: (input: {
    readonly facade: FacadeName;
    readonly intent: string;
    readonly operations: ReadonlyArray<string>;
  }) => Effect.Effect<string | null>;
  readonly captureOutput?: (
    context: ToolContext,
    value: unknown,
  ) => Effect.Effect<RetainedSource | null, unknown>;
}

const operationByIntent: Record<FacadeName, ReadonlyArray<readonly [RegExp, string]>> = {
  "vibe.files": [
    [/\b(list|tree|directory|files?)\b/i, "list"],
    [/\b(read|open|show|contents?)\b/i, "read"],
  ],
  "vibe.repo": [
    [/\b(status|changes?)\b/i, "status"],
    [/\b(diff|patch)\b/i, "diff"],
  ],
  "vibe.history": [
    [/\b(search|find|look\s+up)\b/i, "search"],
    [/\b(read|retrieve|source|payload|event)\b/i, "read"],
  ],
  "vibe.browser": [
    [/\b(snapshot|observe|inspect|read)\b/i, "snapshot"],
    [/\b(navigate|open|go\s+to)\b/i, "navigate"],
  ],
};

const operations: Record<FacadeName, ReadonlySet<string>> = {
  "vibe.files": new Set(["list", "read"]),
  "vibe.repo": new Set(["status", "diff"]),
  "vibe.history": new Set(["search", "read"]),
  "vibe.browser": new Set(["snapshot", "navigate"]),
};

function bounded(
  value: unknown,
  operation: string,
  retrieval: Readonly<{
    threadId: string;
    sourceKind: "payload";
    sourceId: string;
    sourceVersion: string;
  }> | null = null,
): McpToolCallResult {
  const json = JSON.stringify(value) ?? "null";
  const withSource =
    retrieval && value !== null && typeof value === "object" && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>), source: retrieval }
      : retrieval
        ? { value, source: retrieval }
        : value;
  const rendered = JSON.stringify(withSource, null, 2);
  if (Buffer.byteLength(rendered, "utf8") <= VIBE_RESULT_CHAR_LIMIT)
    return mcpToolResultJson(withSource);
  const envelope = (preview: string) => ({
    operation,
    preview,
    truncated: true,
    omissions: {
      count: 1,
      reason: "result-exceeds-default-budget",
      ...(retrieval
        ? {
            retrieve: {
              operation: "synara_read_history_source",
              arguments: {
                threadId: retrieval.threadId,
                sourceKind: retrieval.sourceKind,
                sourceId: retrieval.sourceId,
                sourceVersion: retrieval.sourceVersion,
                byteOffset: Buffer.byteLength(preview, "utf8"),
              },
            },
          }
        : {}),
    },
  });
  const scalarPrefix = (length: number) => {
    const prefix = json.slice(0, length);
    return prefix.length > 0 && /[\uD800-\uDBFF]$/.test(prefix) ? prefix.slice(0, -1) : prefix;
  };
  let low = 0;
  let high = json.length;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    const candidate = scalarPrefix(midpoint);
    if (
      Buffer.byteLength(JSON.stringify(envelope(candidate), null, 2), "utf8") <=
      VIBE_RESULT_CHAR_LIMIT
    )
      low = midpoint;
    else high = midpoint - 1;
  }
  const preview = scalarPrefix(low);
  return mcpToolResultJson(envelope(preview));
}

function clarification(name: FacadeName, intent: string | undefined) {
  const detail = intent
    ? `; intent did not identify one operation: ${JSON.stringify(intent)}`
    : ".";
  return mcpToolResultError(
    boundedMessage(
      `Clarification required for ${name}: provide operation (${[...operations[name]].join(", ")})${detail}`,
    ),
  );
}

function boundedMessage(value: string, limit = VIBE_ERROR_CHAR_LIMIT): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 1)}…`;
}

function boundedError(error: unknown): string {
  return boundedMessage(errorText(error));
}

function routeOperation(name: FacadeName, args: Record<string, unknown>): string | null {
  const explicit = readStringArg(args, "operation")?.trim();
  if (explicit) return operations[name].has(explicit) ? explicit : null;
  const intent = readStringArg(args, "intent")?.trim();
  if (!intent) return null;
  const matches = operationByIntent[name]
    .filter(([pattern]) => pattern.test(intent))
    .map(([, operation]) => operation);
  return matches.length === 1 ? matches[0]! : null;
}

function delegate(
  entries: ReadonlyArray<ToolEntry>,
  toolName: string,
  args: Record<string, unknown>,
  context: ToolContext,
  capture: VibeFacadeToolsInput["captureOutput"],
  requireCapture = false,
  preserveNativeResult = false,
): Effect.Effect<McpToolCallResult, never> {
  const entry = entries.find((candidate) => candidate.definition.name === toolName);
  if (!entry)
    return Effect.succeed(mcpToolResultError(`Unsupported routed operation: ${toolName}.`));
  const { operation: _operation, intent: _intent, ...forwarded } = args;
  return Effect.gen(function* () {
    if (entry.requiresActiveTurn) yield* context.assertCallerTurnActive();
    if (!context.callerCapabilities.has(entry.requiredCapability))
      return mcpToolResultError(
        `This provider session is not authorized for ${entry.requiredCapability}.`,
      );
    return yield* entry.handler(forwarded, context);
  }).pipe(
    Effect.flatMap((result) => {
      if (result.isError) return Effect.succeed(result);
      if (preserveNativeResult) return Effect.succeed(result);
      const value = result.structuredContent ?? result;
      const retained: Effect.Effect<RetainedSource | null, unknown> = capture
        ? capture(context, value)
        : requireCapture
          ? Effect.fail(new ToolInputError("Durable facade output storage is unavailable."))
          : Effect.succeed(null);
      return retained.pipe(
        Effect.map((retrieval) => bounded(value, toolName, retrieval)),
        Effect.catch((error) =>
          Effect.succeed(
            mcpToolResultError(
              `Durable output capture failed after the operation may have committed: ${boundedError(error)}`,
            ),
          ),
        ),
      );
    }),
    Effect.catch((error) => Effect.succeed(mcpToolResultError(boundedError(error)))),
  );
}

async function workspacePath(root: string, requested: string | undefined): Promise<string> {
  const candidate = resolve(root, requested ?? ".");
  const canonical = await resolveRealPathWithinRoot(root, candidate);
  if (!canonical) throw new ToolInputError("Path must resolve inside the caller workspace.");
  return canonical;
}

function rejectNestedGitRoot(git: GitCoreShape, root: string): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const result = yield* git.execute({
      operation: "VibeFacade.verifyGitRoot",
      cwd: root,
      args: ["rev-parse", "--show-toplevel"],
      maxOutputBytes: 4_096,
    });
    const reportedRoot = result.stdout.replace(/\r?\n$/, "");
    if (reportedRoot.length === 0)
      return yield* Effect.fail(new ToolInputError("Git did not report a repository root."));
    const [canonicalRoot, canonicalReportedRoot] = yield* Effect.tryPromise({
      try: () => Promise.all([realpath(root), realpath(reportedRoot)]),
      catch: (error) => error,
    });
    const comparableRoot =
      process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
    const comparableReportedRoot =
      process.platform === "win32" ? canonicalReportedRoot.toLowerCase() : canonicalReportedRoot;
    if (comparableRoot !== comparableReportedRoot)
      return yield* Effect.fail(
        new ToolInputError(
          "Caller workspace must be its own Git root; nested workspaces are not supported.",
        ),
      );
  });
}

function textFromUtf8Offset(value: string, byteOffset: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset > bytes.byteLength)
    throw new ToolInputError("byteOffset must be a valid UTF-8 byte offset.");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(byteOffset));
}

export function makeVibeFacadeTools(input: VibeFacadeToolsInput): ReadonlyArray<ToolEntry> {
  const make = (name: FacadeName): ToolEntry => ({
    requiredCapability: name === "vibe.browser" ? "browser:control" : "thread:read",
    ...(name === "vibe.browser" ? { requiresActiveTurn: true } : {}),
    definition: {
      name,
      description: `Coarse ${name} facade. Provide an explicit allowlisted operation or an intent that identifies exactly one operation. Caller arguments remain authoritative; routed output is bounded to ${VIBE_RESULT_CHAR_LIMIT} characters and reports retrieval omissions. Native tools remain available.`,
      inputSchema: {
        type: "object",
        properties: {
          intent: { type: "string", maxLength: 1000 },
          operation: { type: "string", enum: [...operations[name]] },
          path: { type: "string" },
          query: { type: "string" },
          threadId: { type: "string" },
          sourceKind: { type: "string", enum: ["event", "payload"] },
          sourceId: { type: "string" },
          sourceVersion: { type: "string" },
          byteOffset: { type: "integer", minimum: 0 },
          scope: { type: "string", enum: ["workingTree", "staged", "unstaged", "branch"] },
          target: { type: "object" },
        },
        additionalProperties: true,
      },
      annotations: {
        title: name,
        ...(name === "vibe.browser" ? {} : READ_ONLY_TOOL_ANNOTATIONS),
      },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const rawIntent = args.intent;
        if (typeof rawIntent === "string" && rawIntent.length > VIBE_INTENT_CHAR_LIMIT)
          return mcpToolResultError(
            `Intent exceeds the maximum length of ${VIBE_INTENT_CHAR_LIMIT} characters.`,
          );
        const explicit = readStringArg(args, "operation")?.trim();
        const intent = readStringArg(args, "intent")?.trim();
        const intentMatches = intent
          ? operationByIntent[name]
              .filter(([pattern]) => pattern.test(intent))
              .map(([, candidate]) => candidate)
          : [];
        const routed =
          !explicit && intent && input.routeIntent && intentMatches.length === 1
            ? yield* input
                .routeIntent({
                  facade: name,
                  intent,
                  operations: [...operations[name]],
                })
                .pipe(Effect.orElseSucceed(() => null))
            : null;
        if (
          !explicit &&
          input.routeIntent &&
          intent &&
          routed !== null &&
          routed !== intentMatches[0]
        )
          return clarification(name, intent);
        const operation = explicit
          ? operations[name].has(explicit)
            ? explicit
            : null
          : routed && operations[name].has(routed)
            ? routed
            : routed === null
              ? routeOperation(name, args)
              : null;
        if (!operation) return clarification(name, readStringArg(args, "intent"));

        if (name === "vibe.history") {
          return yield* delegate(
            input.historyTools,
            operation === "search" ? "synara_search_history" : "synara_read_history_source",
            args,
            context,
            undefined,
            false,
            true,
          );
        }
        if (name === "vibe.browser") {
          // The retained catalogue has no browser_snapshot operation. Tabs is
          // the supported semantic observation surface; keep the coarse API's
          // snapshot intent while dispatching only to a real catalogue entry.
          const browserName = operation === "snapshot" ? "browser_tabs" : "browser_navigate";
          return yield* delegate(
            input.browserTools,
            browserName,
            args,
            context,
            input.captureOutput,
            true,
          );
        }
        const scope = readStringArg(args, "scope") ?? "workingTree";
        if (
          !(
            operations[name].has(operation) &&
            ["workingTree", "staged", "unstaged", "branch"].includes(scope)
          )
        )
          return mcpToolResultError(
            "Unknown repository scope. Supported scopes: workingTree, staged, unstaged, branch.",
          );
        const root = yield* input.resolveWorkspaceRoot(context);
        if (!root) return mcpToolResultError("Caller workspace is unavailable.");
        if (name === "vibe.files") {
          if (operation === "read" && !input.workspaceFileSystem)
            return mcpToolResultError("Workspace file service is unavailable.");
          const path = yield* Effect.tryPromise({
            try: () => workspacePath(root, readStringArg(args, "path")),
            catch: (error) => error,
          });
          if (operation === "read") {
            const byteOffset = readNumberArg(args, "byteOffset") ?? 0;
            const requestedPath = readStringArg(args, "path") ?? ".";
            const workspaceFileSystem = input.workspaceFileSystem;
            if (!workspaceFileSystem)
              return mcpToolResultError("Workspace file service is unavailable.");
            const read = yield* workspaceFileSystem.readFile({
              cwd: root,
              relativePath: requestedPath,
              maxBytes: 1_000_000,
            });
            if (read.truncated) return mcpToolResultError("File exceeds the 1 MB read limit.");
            const value = {
              sourceId: read.relativePath,
              byteOffset,
              content: textFromUtf8Offset(read.contents, byteOffset),
            };
            const retrieval = input.captureOutput
              ? yield* input.captureOutput(context, value)
              : yield* Effect.fail(
                  new ToolInputError("Durable facade output storage is unavailable."),
                );
            return bounded(value, operation, retrieval);
          }
          const entries = yield* Effect.tryPromise(() => readdir(path, { withFileTypes: true }));
          const value = {
            sourceId: path,
            entries: entries.map((entry) => ({
              name: entry.name,
              kind: entry.isDirectory() ? "directory" : "file",
            })),
          };
          const retrieval = input.captureOutput
            ? yield* input.captureOutput(context, value)
            : yield* Effect.fail(
                new ToolInputError("Durable facade output storage is unavailable."),
              );
          return bounded(value, operation, retrieval);
        }
        yield* rejectNestedGitRoot(input.git, root);
        if (operation === "diff" && scope !== "workingTree" && readStringArg(args, "path"))
          return mcpToolResultError("path cannot be combined with a non-workingTree scope.");
        const value =
          operation === "status"
            ? yield* input.git.statusDetails(root)
            : scope === "staged"
              ? yield* input.git.readStagedPatch(root)
              : scope === "unstaged"
                ? yield* input.git.readUnstagedPatch(root)
                : scope === "branch"
                  ? yield* input.git.readBranchPatch(root)
                  : yield* input.git.readWorkingTreePatch(root, readStringArg(args, "path"));
        const retrieval = input.captureOutput
          ? yield* input.captureOutput(context, value)
          : yield* Effect.fail(new ToolInputError("Durable facade output storage is unavailable."));
        return bounded(value, operation, retrieval);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(boundedError(error))))),
  });
  return [make("vibe.files"), make("vibe.repo"), make("vibe.history"), make("vibe.browser")];
}
