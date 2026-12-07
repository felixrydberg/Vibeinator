import { readFile, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { Effect } from "effect";

import type { GitCoreShape } from "../git/Services/GitCore.ts";
import { resolveRealPathWithinRoot } from "../workspace/realPathContainment.ts";
import { mcpToolResultError, mcpToolResultJson, type McpToolCallResult } from "./protocol.ts";
import { errorText, readNumberArg, readStringArg, ToolInputError } from "./toolInput.ts";
import {
  gatewayToolErrorResult,
  READ_ONLY_TOOL_ANNOTATIONS,
  type ToolContext,
  type ToolEntry,
} from "./toolRuntime.ts";

export const VIBE_RESULT_CHAR_LIMIT = 12_000;

type FacadeName = "vibe.files" | "vibe.repo" | "vibe.history" | "vibe.browser";

interface VibeFacadeToolsInput {
  readonly git: GitCoreShape;
  readonly historyTools: ReadonlyArray<ToolEntry>;
  readonly browserTools: ReadonlyArray<ToolEntry>;
  readonly resolveWorkspaceRoot: (context: ToolContext) => Effect.Effect<string | null>;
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

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bounded(value: unknown, operation: string): McpToolCallResult {
  const json = JSON.stringify(value) ?? "null";
  if (json.length <= VIBE_RESULT_CHAR_LIMIT) return mcpToolResultJson(value);
  const text = json.slice(0, VIBE_RESULT_CHAR_LIMIT - 240);
  return mcpToolResultJson({
    operation,
    result: text,
    truncated: true,
    omissions: {
      count: 1,
      reason: "result-exceeds-default-budget",
      retrieve: { operation, arguments: { offset: VIBE_RESULT_CHAR_LIMIT - 240 } },
    },
  });
}

function clarification(name: FacadeName, intent: string | undefined) {
  return gatewayToolErrorResult(
    new ToolInputError(
      `Clarification required for ${name}: provide operation (${[...operations[name]].join(", ")})${intent ? `; intent did not identify one operation: ${JSON.stringify(intent)}` : "."}`,
    ),
  );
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
): Effect.Effect<McpToolCallResult, never> {
  const entry = entries.find((candidate) => candidate.definition.name === toolName);
  if (!entry) return Effect.succeed(mcpToolResultError(`Unsupported routed operation: ${toolName}.`));
  const { operation: _operation, intent: _intent, ...forwarded } = args;
  return entry.handler(forwarded, context).pipe(
    Effect.map((result) => bounded(result.structuredContent ?? result, toolName)),
    Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error)))),
  );
}

async function workspacePath(root: string, requested: string | undefined): Promise<string> {
  const candidate = resolve(root, requested ?? ".");
  const canonical = await resolveRealPathWithinRoot(root, candidate);
  if (!canonical) throw new ToolInputError("Path must resolve inside the caller workspace.");
  return canonical;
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
      annotations: { title: name, ...READ_ONLY_TOOL_ANNOTATIONS },
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const operation = routeOperation(name, args);
        if (!operation) return clarification(name, readStringArg(args, "intent"));

        if (name === "vibe.history") {
          return yield* delegate(
            input.historyTools,
            operation === "search" ? "synara_search_history" : "synara_read_history_source",
            args,
            context,
          );
        }
        if (name === "vibe.browser") {
          const browserName = `browser_${operation}`;
          return yield* delegate(input.browserTools, browserName, args, context);
        }
        const root = yield* input.resolveWorkspaceRoot(context);
        if (!root) return mcpToolResultError("Caller workspace is unavailable.");
        if (name === "vibe.files") {
          const path = yield* Effect.tryPromise({
            try: () => workspacePath(root, readStringArg(args, "path")),
            catch: (error) => error,
          });
          if (operation === "read") {
            const content = yield* Effect.tryPromise(() => readFile(path, "utf8"));
            return bounded({ sourceId: path, content }, operation);
          }
          const entries = yield* Effect.tryPromise(() => readdir(path, { withFileTypes: true }));
          return bounded(
            { sourceId: path, entries: entries.map((entry) => ({ name: entry.name, kind: entry.isDirectory() ? "directory" : "file" })) },
            operation,
          );
        }
        if (operation === "status") return bounded(yield* input.git.statusDetails(root), operation);
        const patch = yield* input.git.readWorkingTreePatch(root, readStringArg(args, "path"));
        return bounded(patch, operation);
      }).pipe(Effect.catch((error) => Effect.succeed(mcpToolResultError(errorText(error))))),
  });
  return [make("vibe.files"), make("vibe.repo"), make("vibe.history"), make("vibe.browser")];
}
