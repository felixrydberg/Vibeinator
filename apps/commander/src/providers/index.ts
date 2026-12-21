import { createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { detectPstackForProvider } from "../pstack.ts";
import { codexUsageExchange, parseQuota } from "./usage.ts";
import { SubagentTracker } from "./subagents.ts";
import modelCatalog from "./model-catalog.json" with { type: "json" };
import { StringDecoder } from "node:string_decoder";
import { resolve as resolvePath } from "node:path";
import {
  type ProviderAuthenticationStatus,
  type ProviderEvent,
  type ProviderId,
  type ProviderModelAlias,
  type ProviderPermissionProfile,
  type ProviderProbe,
  type ProviderReasoningEffort,
  type ProviderRunEvidence,
  type ProviderRunResult,
  type ProviderUsage,
  type ProviderUsageTotals,
  isProviderId,
  isProviderPermissionProfile,
  parseProviderEvent,
} from "../../../../packages/contracts/src/providerCli.ts";
import { terminateOwnedProcessTree } from "../../../../packages/shared/src/commanderProcessTree.ts";
import {
  hasPathSeparator,
  resolveProviderExecutable,
} from "../../../../packages/shared/src/executable.ts";
import {
  createProviderCredentialStreamRedactor,
  redactProviderCredentials,
} from "../../../../packages/shared/src/providerCredentials.ts";
import {
  didProcessFailToSpawn,
  spawnProcess,
} from "../../../../packages/shared/src/processRuntime.ts";
import { providerModelLabel } from "../../../../packages/shared/src/providerModelDisplay.ts";

const DEFAULT_EXECUTABLE: Record<ProviderId, string> = {
  codex: "codex",
  claude: "claude",
  antigravity: "agy",
};
const REASONING_EFFORTS: Record<ProviderId, ReadonlyArray<ProviderReasoningEffort>> = {
  codex: ["low", "medium", "high", "xhigh"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  antigravity: [],
};
const antigravityCatalog = modelCatalog.providers.antigravity;
const antigravityEffortSuffixes = Object.entries(antigravityCatalog.effortSuffixes) as [
  ProviderReasoningEffort,
  string,
][];
const MODEL_ALIASES: Record<ProviderId, ReadonlyArray<ProviderModelAlias>> = {
  codex: [],
  claude: [
    { id: "opus", label: "Opus" },
    { id: "sonnet", label: "Sonnet" },
    { id: "fable", label: "Fable" },
    { id: "haiku", label: "Haiku" },
  ],
  antigravity: [],
};

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_PROMPT_CHARS = 200_000;
const MAX_FRAME_CHARS = 1_048_576;
const MAX_TOTAL_OUTPUT_CHARS = 8_000_000;
const MAX_COMMAND_OUTPUT_BYTES = 65_536;
const MAX_CODEX_MODEL_OUTPUT_BYTES = 2 * 1_048_576;
const COMMAND_TIMEOUT_MS = 8_000;
const ANSI_ESCAPE_PATTERN = new RegExp(String.fromCharCode(27) + "\\[[0-?]*[ -/]*[@-~]", "gu");
export interface RunProviderInput {
  readonly provider: ProviderId;
  readonly executable?: string;
  readonly cwd: string;
  readonly model?: string;
  readonly reasoningEffort?: ProviderReasoningEffort;
  readonly sessionId?: string;
  readonly permissionProfile?: ProviderPermissionProfile;
  /** Force the provider into its read-only planning/review mode. */
  readonly workflowReadOnly?: boolean;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly fullAccess?: boolean;
  readonly onEvent: (event: ProviderEvent) => void | Promise<void>;
}

type TerminalStatus = "success" | "error";

interface ParsedFrame {
  readonly sessionId?: string;
  readonly invalidSessionEvidence?: boolean;
  readonly terminal?: TerminalStatus;
  readonly quotaExhausted?: boolean;
  readonly events: ReadonlyArray<ProviderEvent>;
}

interface RunInvocation {
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
}

interface TextAccumulator {
  readonly subagents: SubagentTracker;
  readonly byItemId: Map<string, string>;
  readonly startedTextParts: Set<string>;
  readonly completedTextParts: Set<string>;
  readonly streamedMessageIds: Set<string>;
  readonly emittedAssistantMessageIds: Set<string>;
  activeClaudeMessageId: string;
  nextClaudeMessageId: number;
}

interface CommandOutput {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | undefined;
}

function safeExecutable(provider: ProviderId, executable?: string): string {
  const command = executable?.trim() || DEFAULT_EXECUTABLE[provider];
  if (
    command.length > 4096 ||
    command.includes("\0") ||
    command.includes("\r") ||
    command.includes("\n")
  ) {
    throw new TypeError("Invalid provider executable path.");
  }
  if (process.platform === "win32" && /^[A-Za-z]:(?![\\/])/u.test(command)) {
    throw new TypeError("Drive-relative provider executable paths are not supported.");
  }
  return hasPathSeparator(command) ? resolvePath(command) : command;
}

function safeModelSlug(value: string): boolean {
  return MODEL_PATTERN.test(value);
}

export function validateProviderModel(
  provider: ProviderId,
  model: string,
  availableModels?: ReadonlyArray<string>,
): boolean {
  if (!isProviderId(provider)) return false;
  if (!safeModelSlug(model)) return false;
  if (provider === "codex") return true;
  if (availableModels && availableModels.length > 0) return availableModels.includes(model);
  return true;
}

function validSessionId(provider: ProviderId, sessionId: string): boolean {
  return isProviderId(provider) && sessionId.length <= 128 && SESSION_ID_PATTERN.test(sessionId);
}

export async function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  cwd = process.cwd(),
  maxStdoutBytes = MAX_COMMAND_OUTPUT_BYTES,
  options: {
    signal?: AbortSignal;
    rpc?: ReturnType<typeof codexUsageExchange>;
    excludedDirectories?: string[];
  } = {},
): Promise<CommandOutput> {
  const { signal, rpc } = options;
  signal?.throwIfAborted();
  const resolvedCommand = resolveProviderExecutable(command, {
    cwd,
    excludedDirectories: options.excludedDirectories,
  });
  if (!resolvedCommand) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("Provider executable was not available through an absolute trusted path."),
    };
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnProcess(resolvedCommand, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      ownProcessGroup: true,
      requireExecutable: true,
    });
  } catch (error) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error : new Error("Provider command could not run."),
    };
  }

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let outputExceeded = false;
  let timedOut = false;
  let launchError: Error | undefined;
  let termination: ReturnType<typeof terminateOwnedProcessTree> | undefined;
  let resolveTerminationRequested!: () => void;
  const terminationRequested = new Promise<void>((resolve) => {
    resolveTerminationRequested = resolve;
  });
  const terminate = () => {
    if (!termination) {
      termination = terminateOwnedProcessTree(child);
      resolveTerminationRequested();
    }
    return termination;
  };
  const collect = (target: "stdout" | "stderr", chunk: string) => {
    const bytes = Buffer.byteLength(chunk);
    const existing = target === "stdout" ? stdoutBytes : stderrBytes;
    const outputLimit = target === "stdout" ? maxStdoutBytes : MAX_COMMAND_OUTPUT_BYTES;
    if (existing + bytes > outputLimit) {
      outputExceeded = true;
      void terminate();
      return;
    }
    if (target === "stdout") {
      stdoutBytes += bytes;
      stdout += chunk;
      if (rpc && !termination) {
        let end: number;
        try {
          while ((end = stdout.indexOf("\n")) >= 0) {
            const line = stdout.slice(0, end).trim();
            stdout = stdout.slice(end + 1);
            if (!line) continue;
            const reply = rpc.receive(line);
            if (reply === null) child.stdin.end();
            else if (reply) child.stdin.write(reply);
          }
        } catch {
          launchError = new Error("Invalid app-server response.");
          void terminate();
        }
      }
    } else {
      stderrBytes += bytes;
      stderr += chunk;
    }
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => collect("stdout", chunk));
  child.stderr.on("data", (chunk: string) => collect("stderr", chunk));
  child.on("error", (error) => {
    launchError = error;
  });
  child.stdin.on("error", () => undefined);
  child.stdout.on("error", (error) => {
    launchError ??= error;
  });
  child.stderr.on("error", (error) => {
    launchError ??= error;
  });
  const closePromise = waitForClose(child);
  const timeout = setTimeout(() => {
    timedOut = true;
    void terminate();
  }, COMMAND_TIMEOUT_MS);
  const abort = () => {
    void terminate();
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (rpc) child.stdin.write(rpc.initial);
  else child.stdin.end();
  const closed = await waitForCloseUntilCancellation(closePromise, terminationRequested, 4_000);
  signal?.removeEventListener("abort", abort);
  clearTimeout(timeout);
  if (closed.kind === "timeout") {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    void termination;
    return {
      status: null,
      stdout,
      stderr,
      error: new Error("Provider command exit could not be verified after teardown."),
    };
  }
  if (termination) {
    const terminationResult = await termination;
    if (!terminationResult.treeExited) {
      return {
        status: closed.value.code,
        stdout,
        stderr,
        error: new Error("Provider command process tree exit could not be verified."),
      };
    }
  }

  return {
    status: closed.value.code,
    stdout,
    stderr,
    error:
      launchError ??
      (timedOut ? new Error("Provider command exceeded its time limit.") : undefined) ??
      (outputExceeded ? new Error("Provider command output exceeded its limit.") : undefined),
  };
}

function parseVersion(output: string): string | undefined {
  const match = /(?:^|\s)v?(\d+\.\d+\.\d+)(?:\b|$)/u.exec(output);
  return match?.[1];
}

function isAtLeastVersion(
  version: string | undefined,
  target: readonly [number, number, number],
): boolean {
  if (!version) return false;
  const values = version.split(".").map(Number);
  for (let index = 0; index < target.length; index += 1) {
    const left = values[index] ?? 0;
    const right = target[index] ?? 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return true;
}

function statusFromCommand(
  provider: ProviderId,
  output: CommandOutput,
): ProviderAuthenticationStatus {
  if (provider === "codex") {
    if (output.status === 0) return "authenticated";
    if (
      output.status === 1 ||
      /not logged in|unauthenticated|login required/iu.test(output.stderr)
    ) {
      return "unauthenticated";
    }
    return "unknown";
  }
  if (provider === "antigravity") {
    if (output.status === 0) return "authenticated";
    if (output.status === 1) return "unauthenticated";
    return "unknown";
  }
  try {
    const status: unknown = JSON.parse(output.stdout);
    if (typeof status !== "object" || status === null || Array.isArray(status)) return "unknown";
    const record = status as Record<string, unknown>;
    if (record.loggedIn === true || record.logged_in === true) return "authenticated";
    if (record.loggedIn === false || record.logged_in === false || record.authMethod === "none") {
      return "unauthenticated";
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}

function parseModelNames(output: string): string[] {
  const models: string[] = [];
  const withoutAnsi = output.replace(ANSI_ESCAPE_PATTERN, "");
  for (const line of withoutAnsi.split(/\r?\n/u)) {
    const first = line
      .trim()
      .replace(/^[*•>-]+\s*/u, "")
      .split(/\s+/u)[0];
    if (
      first &&
      MODEL_PATTERN.test(first) &&
      !/^(?:model|models|name|available|default)$/iu.test(first) &&
      !models.includes(first)
    )
      models.push(first);
  }
  return models;
}

function parseCodexBundledModels(output: string): string[] {
  try {
    const parsed: unknown = JSON.parse(output);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    const models = (parsed as Record<string, unknown>).models;
    if (!Array.isArray(models)) return [];
    const visible: string[] = [];
    for (const candidate of models) {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
      const record = candidate as Record<string, unknown>;
      const slug = record.slug;
      if (
        record.visibility === "list" &&
        typeof slug === "string" &&
        MODEL_PATTERN.test(slug) &&
        !visible.includes(slug)
      )
        visible.push(slug);
    }
    return visible;
  } catch {
    return [];
  }
}

function antigravityModelAliases(models: ReadonlyArray<string>): ProviderModelAlias[] {
  type ModelGroup = {
    id: string;
    label: string;
    effortModels: Partial<Record<ProviderReasoningEffort, string>>;
    hasDefaultModel: boolean;
  };
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    const effortSuffix = antigravityEffortSuffixes.find(([, suffix]) => model.endsWith(suffix));
    if (effortSuffix) {
      const [effort, suffix] = effortSuffix;
      const id = model.slice(0, -suffix.length);
      if (!id) continue;
      const group = groups.get(id) ?? {
        id,
        label: providerModelLabel(id),
        effortModels: {},
        hasDefaultModel: false,
      };
      group.effortModels[effort] = model;
      groups.set(id, group);
      continue;
    }
    const group = groups.get(model) ?? {
      id: model,
      label: providerModelLabel(model),
      effortModels: {},
      hasDefaultModel: true,
    };
    group.hasDefaultModel = true;
    groups.set(model, group);
  }
  return [...groups.values()].map((group) => {
    const defaultEffort = group.hasDefaultModel
      ? undefined
      : (Object.keys(group.effortModels)[0] as ProviderReasoningEffort | undefined);
    const alias: ProviderModelAlias = {
      id: group.id,
      label: group.label,
      effortModels: group.effortModels,
    };
    if (defaultEffort) Object.assign(alias, { defaultEffort });
    return alias;
  });
}

function probeArguments(provider: ProviderId): {
  readonly version: string[];
  readonly auth: string[];
  readonly models: string[];
} {
  switch (provider) {
    case "codex":
      return { version: ["--version"], auth: ["login", "status"], models: [] };
    case "claude":
      return { version: ["--version"], auth: ["auth", "status", "--json"], models: [] };
    case "antigravity":
      return { version: ["--version"], auth: ["login", "--status"], models: ["models"] };
  }
}

function authArguments(provider: ProviderId): string[] {
  return probeArguments(provider).auth;
}

async function discoveredModels(
  provider: ProviderId,
  command: string,
  installed: boolean,
): Promise<string[]> {
  if (!installed) return [];
  if (provider === "claude") return [];
  const codex = provider === "codex";
  const output = codex
    ? await runCommand(
        command,
        ["debug", "models", "--bundled"],
        process.cwd(),
        MAX_CODEX_MODEL_OUTPUT_BYTES,
      )
    : await runCommand(command, ["models"]);
  if (output.error !== undefined || output.status !== 0) return [];
  return codex ? parseCodexBundledModels(output.stdout) : parseModelNames(output.stdout);
}

function supportsUsage(provider: ProviderId, version: string | undefined): boolean {
  switch (provider) {
    case "codex":
      return true;
    case "claude":
      return isAtLeastVersion(version, [2, 1, 273]);
    case "antigravity":
      return isAtLeastVersion(version, [1, 5, 22]);
  }
}

export async function probeProvider(
  provider: ProviderId,
  executable?: string,
): Promise<ProviderProbe> {
  if (!isProviderId(provider)) throw new TypeError("Unsupported provider.");
  const command = safeExecutable(provider, executable);
  const resolvedCommand = resolveProviderExecutable(command, { cwd: process.cwd() });
  const commands = probeArguments(provider);
  const versionResult = await runCommand(resolvedCommand ?? command, commands.version);
  const version = parseVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
  const installed = versionResult.error === undefined && versionResult.status === 0;
  const authentication = installed
    ? statusFromCommand(
        provider,
        await runCommand(resolvedCommand ?? command, authArguments(provider)),
      )
    : "unknown";
  const usage = installed && supportsUsage(provider, version);
  const models = await discoveredModels(provider, resolvedCommand ?? command, installed);
  const modelAliases =
    provider === "antigravity"
      ? antigravityModelAliases(models)
      : provider === "codex"
        ? models.map(
            (model): ProviderModelAlias => ({ id: model, label: providerModelLabel(model) }),
          )
        : MODEL_ALIASES[provider];
  const reasoningEfforts =
    provider === "antigravity"
      ? [...new Set(modelAliases.flatMap((alias) => Object.keys(alias.effortModels ?? {})))]
      : REASONING_EFFORTS[provider];
  return {
    provider,
    executable: resolvedCommand ?? command,
    installed,
    ...(version ? { version } : {}),
    authentication,
    models,
    capabilities: {
      start: true,
      resume: true,
      stop: true,
      usage,
      fullAccess: false,
      ...(modelAliases.length ? { modelAliases } : {}),
      reasoningEfforts: reasoningEfforts as ReadonlyArray<ProviderReasoningEffort>,
    },
    pstack: detectPstackForProvider(provider),
  };
}

export async function getProviderUsage(
  provider: ProviderId,
  executable?: string,
  signal?: AbortSignal,
): Promise<ProviderUsage> {
  if (!isProviderId(provider)) throw new TypeError("Unsupported provider.");
  const command = resolveProviderExecutable(safeExecutable(provider, executable), {
    cwd: process.cwd(),
  });
  const unavailable = (message: string): ProviderUsage => ({
    provider,
    supported: false,
    observedAt: new Date().toISOString(),
    windows: [],
    message,
  });
  if (!command) return unavailable("Provider CLI unavailable. Check its executable path.");
  const rpc = provider === "codex" ? codexUsageExchange() : undefined;
  const args =
    provider === "codex"
      ? ["app-server", "--listen", "stdio://"]
      : provider === "claude"
        ? [
            "--safe-mode",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--tools",
            "",
            "--output-format",
            "stream-json",
            "--verbose",
            "--print",
            "/usage",
          ]
        : ["usage", "--json"];
  const cwd = await mkdtemp(resolvePath(tmpdir(), "commander-usage-"));
  try {
    // Older CLIs may treat an unknown command as a prompt.
    if (provider !== "codex") {
      const version = await runCommand(command, ["--version"], cwd, MAX_COMMAND_OUTPUT_BYTES, {
        signal,
      });
      if (version.error || version.status !== 0)
        return unavailable("Could not verify the provider CLI version.");
      if (!supportsUsage(provider, parseVersion(version.stdout + "\n" + version.stderr)))
        return unavailable("This CLI version does not support structured quota reports.");
    }
    const output = await runCommand(command, args, cwd, 1_048_576, { signal, rpc });
    if (!output.error && output.status === 0 && !signal?.aborted) {
      const windows = provider === "codex" ? rpc!.windows() : parseQuota(provider, output.stdout);
      if (windows.length > 0 && windows.length <= 100)
        return { provider, supported: true, observedAt: new Date().toISOString(), windows };
    }
  } catch {
    // Never surface raw provider output or parser diagnostics.
  } finally {
    await rmdir(cwd).catch(() => undefined);
  }
  return unavailable("Quota unavailable. Check the CLI version, sign-in and plan support.");
}

function safeUsageTotals(value: unknown): ProviderUsageTotals | undefined {
  const event = parseProviderEvent({ type: "usage", usage: value });
  return event?.type === "usage" ? event.usage : undefined;
}

function claudeUsageTotals(value: unknown): ProviderUsageTotals | undefined {
  const usage = safeUsageTotals(value);
  if (!usage || usage.inputTokens === undefined || !value || typeof value !== "object")
    return usage;
  // Claude reports uncached input, cache reads and cache writes as disjoint counts.
  const raw = value as Record<string, unknown>;
  const read = raw.cache_read_input_tokens ?? 0;
  const written = raw.cache_creation_input_tokens ?? 0;
  if (
    typeof read !== "number" ||
    typeof written !== "number" ||
    !Number.isSafeInteger(read) ||
    !Number.isSafeInteger(written) ||
    read < 0 ||
    written < 0
  )
    return usage;
  const inputTokens = usage.inputTokens + read + written;
  if (!Number.isSafeInteger(inputTokens)) return usage;
  return {
    ...usage,
    inputTokens,
    ...(raw.cache_read_input_tokens !== undefined ? { cachedInputTokens: read } : {}),
  };
}

function toolKind(name: unknown): "command" | "file" | "search" | "other" {
  if (typeof name !== "string") return "other";
  const normalized = name.toLowerCase();
  if (/command|terminal|shell|run_command/u.test(normalized)) return "command";
  if (/file|edit|write|patch/u.test(normalized)) return "file";
  if (/search|grep|glob/u.test(normalized)) return "search";
  return "other";
}

function safeNativeSessionId(provider: ProviderId, value: unknown): string | undefined {
  if (typeof value !== "string" || !validSessionId(provider, value)) return undefined;
  return value;
}

function nativeSessionEvidence(
  provider: ProviderId,
  value: unknown,
): Pick<ParsedFrame, "sessionId" | "invalidSessionEvidence"> {
  const sessionId = safeNativeSessionId(provider, value);
  return sessionId ? { sessionId } : { invalidSessionEvidence: true };
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Codex documents these machine-readable markers for terminal spend/usage-limit failures.
 * Do not infer quota exhaustion from a free-form provider message.
 */
function codexQuotaExhausted(value: Record<string, unknown>): boolean {
  const error = isRecordValue(value.error) ? value.error : undefined;
  return (
    value.codexErrorInfo === "gatewaySpendLimitExceeded" ||
    error?.codexErrorInfo === "gatewaySpendLimitExceeded" ||
    error?.type === "usage_limit_reached"
  );
}

function claudeTypedQuota(candidate: Record<string, unknown> | undefined): boolean {
  return (
    candidate?.type === "quota_exceeded" ||
    candidate?.type === "usage_limit_reached" ||
    candidate?.code === "quota_exceeded" ||
    candidate?.code === "usage_limit_reached"
  );
}

/**
 * Claude's generic API rate_limit_error can be transient. Require either its explicit quota
 * code or the CLI's structured rejected rate-limit event; never classify error prose.
 */
function claudeQuotaExhausted(value: Record<string, unknown>): boolean {
  const error = isRecordValue(value.error) ? value.error : undefined;
  const nestedError = isRecordValue(value.result) ? value.result.error : undefined;
  const rateLimitInfo = isRecordValue(value.rate_limit_info) ? value.rate_limit_info : undefined;
  return (
    claudeTypedQuota(error) ||
    (isRecordValue(nestedError) && claudeTypedQuota(nestedError)) ||
    (value.type === "rate_limit_event" && rateLimitInfo?.status === "rejected")
  );
}

/**
 * Antigravity documents AGY_ERROR on stderr with canonical status, error code and retryability.
 * Only a canonical quota status or a non-retryable RESOURCE_EXHAUSTED/429 is terminal quota
 * evidence; status text and ordinary result.error strings are intentionally ignored.
 */
function antigravityQuotaFromStderr(stderr: string): boolean {
  for (const line of stderr.split(/\r?\n/u)) {
    const marker = line.indexOf("AGY_ERROR:");
    if (marker < 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(line.slice(marker + "AGY_ERROR:".length).trim());
    } catch {
      continue;
    }
    if (!isRecordValue(value)) continue;
    const status = value.status ?? value.canonical_status ?? value.canonicalStatus;
    const code = value.code ?? value.grpc_code ?? value.http_code;
    if (status === "QUOTA_EXHAUSTED") return true;
    if (value.retryable === false && (code === "RESOURCE_EXHAUSTED" || code === 429)) {
      return true;
    }
  }
  return false;
}

function deltaForItem(
  accumulator: TextAccumulator,
  item: Record<string, unknown>,
): string | undefined {
  if (typeof item.text !== "string") return undefined;
  const id = typeof item.id === "string" ? item.id : "default";
  const previous = accumulator.byItemId.get(id) ?? "";
  const current = item.text;
  accumulator.byItemId.set(id, current);
  if (current.startsWith(previous)) return current.slice(previous.length) || undefined;
  return current;
}

function startTextPart(state: TextAccumulator, partId: string): ProviderEvent[] {
  if (state.startedTextParts.has(partId)) return [];
  state.startedTextParts.add(partId);
  return [{ type: "text_part", partId, state: "started" }];
}

function completeTextPart(state: TextAccumulator, partId: string): ProviderEvent[] {
  if (!state.startedTextParts.has(partId) || state.completedTextParts.has(partId)) return [];
  state.completedTextParts.add(partId);
  return [{ type: "text_part", partId, state: "completed" }];
}

function safeTextPartId(provider: "codex" | "claude", providerItemId: string): string {
  const digest = createHash("sha256").update(providerItemId).digest("hex").slice(0, 20);
  return `${provider}:${digest}`;
}

function parseCodexFrame(value: Record<string, unknown>, state: TextAccumulator): ParsedFrame {
  const type = value.type;
  if (type === "thread.started") {
    return { ...nativeSessionEvidence("codex", value.thread_id), events: [] };
  }
  if (type === "turn.started") {
    return { events: [{ type: "status", status: "running" }] };
  }
  if (type === "turn.completed") {
    const usage = safeUsageTotals(value.usage);
    return {
      terminal: "success",
      events: [{ type: "result", status: "success", ...(usage ? { usage } : {}) }],
    };
  }
  if (type === "turn.failed" || type === "error") {
    return {
      terminal: "error",
      ...(codexQuotaExhausted(value) ? { quotaExhausted: true } : {}),
      events: [{ type: "result", status: "error" }],
    };
  }
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item =
      typeof value.item === "object" && value.item !== null
        ? (value.item as Record<string, unknown>)
        : undefined;
    if (!item) return { events: [] };
    if (item.type === "agent_message") {
      const text = deltaForItem(state, item);
      const sourceItemId = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
      const partId = sourceItemId ? safeTextPartId("codex", sourceItemId) : undefined;
      const events: ProviderEvent[] = [];
      if (partId && (type === "item.started" || text)) {
        events.push(...startTextPart(state, partId));
      }
      if (text) {
        events.push(
          { type: "status", status: "running" },
          { type: "text_delta", text, ...(partId ? { partId } : {}) },
        );
      }
      if (type === "item.completed" && partId) {
        events.push(...completeTextPart(state, partId));
      }
      return {
        events,
      };
    }
    const itemType = typeof item.type === "string" ? item.type : "";
    const agents = itemType === "collab_tool_call" ? state.subagents.codex(item) : [];
    const stateValue =
      type === "item.started" ? "started" : type === "item.completed" ? "completed" : undefined;
    return {
      events: stateValue
        ? [
            { type: "status", status: "running" },
            {
              type: "tool",
              kind: toolKind(itemType),
              state: itemType === "error" ? "failed" : stateValue,
            },
            ...agents,
          ]
        : agents,
    };
  }
  return { events: [] };
}

function parseClaudeFrame(value: Record<string, unknown>, state: TextAccumulator): ParsedFrame {
  if (value.type === "system" && value.subtype === "init") {
    return { ...nativeSessionEvidence("claude", value.session_id), events: [] };
  }
  if (value.type === "stream_event" && typeof value.event === "object" && value.event !== null) {
    const event = value.event as Record<string, unknown>;
    if (event.type === "message_start") {
      const message =
        typeof event.message === "object" && event.message !== null
          ? (event.message as Record<string, unknown>)
          : undefined;
      const messageId =
        typeof message?.id === "string" && message.id.length > 0
          ? message.id
          : `claude-message-${state.nextClaudeMessageId++}`;
      state.activeClaudeMessageId = messageId;
      return { events: [] };
    }
    if (event.type === "message_stop") {
      return {
        events: completeTextPart(state, safeTextPartId("claude", state.activeClaudeMessageId)),
      };
    }
    if (
      event.type === "content_block_delta" &&
      typeof event.delta === "object" &&
      event.delta !== null
    ) {
      const delta = event.delta as Record<string, unknown>;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        state.streamedMessageIds.add(state.activeClaudeMessageId);
      }
      const partId = safeTextPartId("claude", state.activeClaudeMessageId);
      const textEvents =
        delta.type === "text_delta" && typeof delta.text === "string"
          ? [
              ...startTextPart(state, partId),
              { type: "text_delta" as const, text: delta.text, partId },
            ]
          : [];
      return {
        events: textEvents.length ? [{ type: "status", status: "running" }, ...textEvents] : [],
      };
    }
    if (
      event.type === "content_block_start" &&
      typeof event.content_block === "object" &&
      event.content_block !== null
    ) {
      const block = event.content_block as Record<string, unknown>;
      if (block.type === "tool_use") state.streamedMessageIds.add(state.activeClaudeMessageId);
      return {
        events:
          block.type === "tool_use"
            ? [
                { type: "status", status: "running" },
                { type: "tool", kind: toolKind(block.name), state: "started" },
              ]
            : [],
      };
    }
  }
  if (value.type === "user" && typeof value.message === "object" && value.message !== null) {
    const message = value.message as Record<string, unknown>;
    const blocks = Array.isArray(message.content) ? message.content : [];
    return {
      events: blocks.flatMap((block: unknown) => {
        if (typeof block !== "object" || block === null) return [];
        const record = block as Record<string, unknown>;
        return record.type === "tool_result"
          ? [
              {
                type: "tool",
                kind: "other" as const,
                state: record.is_error === true ? ("failed" as const) : ("completed" as const),
              },
            ]
          : [];
      }),
    };
  }
  if (value.type === "assistant" && typeof value.message === "object" && value.message !== null) {
    const message = value.message as Record<string, unknown>;
    const messageId =
      typeof message.id === "string" && message.id.length > 0
        ? message.id
        : state.activeClaudeMessageId;
    const partId = safeTextPartId("claude", messageId);
    if (state.streamedMessageIds.has(messageId) || state.emittedAssistantMessageIds.has(messageId))
      return { events: completeTextPart(state, partId) };
    state.emittedAssistantMessageIds.add(messageId);
    const blocks = Array.isArray(message.content) ? message.content : [];
    const hasText = blocks.some(
      (block: unknown) =>
        typeof block === "object" &&
        block !== null &&
        (block as Record<string, unknown>).type === "text" &&
        typeof (block as Record<string, unknown>).text === "string",
    );
    const events: ProviderEvent[] = hasText ? startTextPart(state, partId) : [];
    events.push(
      ...blocks.flatMap<ProviderEvent>((block: unknown) => {
        if (typeof block !== "object" || block === null) return [];
        const record = block as Record<string, unknown>;
        if (record.type === "text" && typeof record.text === "string") {
          return [
            { type: "status", status: "running" },
            { type: "text_delta", text: record.text, partId },
          ];
        }
        if (record.type === "tool_use") {
          return [
            { type: "status", status: "running" },
            { type: "tool", kind: toolKind(record.name), state: "started" },
          ];
        }
        return [];
      }),
    );
    if (hasText) events.push(...completeTextPart(state, partId));
    return { events };
  }
  if (value.type === "rate_limit_event") {
    return {
      ...(claudeQuotaExhausted(value) ? { quotaExhausted: true } : {}),
      events: [],
    };
  }
  if (value.type === "result") {
    const terminal: TerminalStatus =
      value.subtype === "success" && value.is_error !== true ? "success" : "error";
    const usage = claudeUsageTotals(value.usage);
    return {
      terminal,
      ...(claudeQuotaExhausted(value) ? { quotaExhausted: true } : {}),
      events: [{ type: "result", status: terminal, ...(usage ? { usage } : {}) }],
    };
  }
  if (value.type === "error") {
    return {
      terminal: "error",
      ...(claudeQuotaExhausted(value) ? { quotaExhausted: true } : {}),
      events: [{ type: "result", status: "error" }],
    };
  }
  return { events: [] };
}

const MAX_STDERR_CAPTURE_CHARS = 16_384;
const APPROVAL_STDERR_PATTERN =
  /(?:approval\s+required|requires?\s+(?:user\s+)?approval|waiting\s+for\s+approval|soft[- ]den(?:y|ied)|permission\s+(?:denied|required)|missing\s+permission\s+rule)/iu;

function parseAntigravityFrame(value: Record<string, unknown>): ParsedFrame {
  if (value.event === "init") {
    return { ...nativeSessionEvidence("antigravity", value.conversation_id), events: [] };
  }
  if (
    value.event === "approval_request" ||
    value.event === "permission_request" ||
    value.event === "permission_denied"
  ) {
    const tool =
      typeof value.tool_name === "string"
        ? value.tool_name
        : typeof value.tool === "string"
          ? value.tool
          : undefined;
    const rawMessage =
      typeof value.message === "string" && value.message.trim().length > 0
        ? value.message.trim()
        : `Provider requested interactive approval${tool ? ` for ${tool}` : ""}, which Commander cannot answer headlessly.`;
    return {
      events: [
        {
          type: "approval",
          state: value.event === "permission_denied" ? "denied" : "required",
          message: redactProviderCredentials(rawMessage).slice(0, 1000),
          ...(tool ? { tool: tool.slice(0, 128) } : {}),
        },
      ],
    };
  }
  if (
    value.event === "step_update" &&
    typeof value.step_update === "object" &&
    value.step_update !== null
  ) {
    const step = value.step_update as Record<string, unknown>;
    if (step.state === "WAITING_FOR_APPROVAL" || step.state === "PERMISSION_DENIED") {
      const tool = typeof step.tool_name === "string" ? step.tool_name : undefined;
      return {
        events: [
          {
            type: "approval",
            state: step.state === "PERMISSION_DENIED" ? "denied" : "required",
            message: `Provider requested approval${tool ? ` for ${tool}` : ""} that Commander cannot answer in headless mode.`,
            ...(tool ? { tool: tool.slice(0, 128) } : {}),
          },
        ],
      };
    }
    const state =
      step.state === "DONE" ? "completed" : step.state === "ERROR" ? "failed" : "started";
    if (step.step_type === "agent_response") {
      return {
        events:
          typeof step.text_delta === "string"
            ? [
                { type: "status", status: "running" },
                { type: "text_delta", text: step.text_delta },
              ]
            : [],
      };
    }
    if (step.step_type === "tool") {
      return {
        events: [
          { type: "status", status: "running" },
          { type: "tool", kind: toolKind(step.tool_name), state },
        ],
      };
    }
    return { events: [] };
  }
  if (value.event === "result" && typeof value.result === "object" && value.result !== null) {
    const result = value.result as Record<string, unknown>;
    const status =
      result.status === "SUCCESS"
        ? "success"
        : result.status === "ERROR" || result.status === "FAILED"
          ? "error"
          : undefined;
    if (!status) return { events: [] };
    const usage = safeUsageTotals(result.usage);
    return {
      terminal: status,
      events: [{ type: "result", status, ...(usage ? { usage } : {}) }],
    };
  }
  return { events: [] };
}

function parseProviderFrame(
  provider: ProviderId,
  value: unknown,
  state: TextAccumulator,
): ParsedFrame {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { events: [] };
  const frame = value as Record<string, unknown>;
  switch (provider) {
    case "codex":
      return parseCodexFrame(frame, state);
    case "claude": {
      const agents = state.subagents.claude(frame);
      if (frame.parent_tool_use_id != null) return { events: agents };
      const parent = parseClaudeFrame(frame, state);
      return agents.length ? { ...parent, events: [...parent.events, ...agents] } : parent;
    }
    case "antigravity":
      return parseAntigravityFrame(frame);
  }
}

function buildInvocation(input: RunProviderInput): RunInvocation {
  const modelArgs = input.model ? ["--model", input.model] : [];
  const effort = input.reasoningEffort;
  const profile: ProviderPermissionProfile =
    input.workflowReadOnly === true ? "read-only" : (input.permissionProfile ?? "read-only");
  if (input.provider === "codex") {
    const sandboxMode = profile === "workspace-write" ? "workspace-write" : "read-only";
    const effortArgs = effort ? ["--config", `model_reasoning_effort="${effort}"`] : [];
    const common = ["exec", "--sandbox", sandboxMode, ...modelArgs, ...effortArgs];
    return input.sessionId
      ? {
          args: [...common, "resume", "--json", "--skip-git-repo-check", input.sessionId, "-"],
          stdin: `${input.prompt}\n`,
        }
      : {
          args: [...common, "--json", "--skip-git-repo-check", "-"],
          stdin: `${input.prompt}\n`,
        };
  }
  if (input.provider === "claude") {
    const permissionMode = profile === "workspace-write" ? "acceptEdits" : "plan";
    return {
      args: [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode",
        permissionMode,
        ...modelArgs,
        ...(effort ? ["--effort", effort] : []),
        ...(input.sessionId ? ["--resume", input.sessionId] : []),
      ],
      stdin: `${JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: input.prompt }] },
      })}\n`,
    };
  }
  return {
    args: [
      "--mode",
      profile === "workspace-write" ? "accept-edits" : "plan",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      ...modelArgs,
      ...(input.sessionId ? ["--conversation", input.sessionId] : []),
    ],
    stdin: `${JSON.stringify({ event: "user", message: { content: input.prompt } })}\n`,
  };
}

function genericErrorMessage(result: ProviderRunResult): string {
  switch (result.evidence) {
    case "spawn_error":
      return "Provider process could not be started.";
    case "signal":
      return "Provider cancellation was requested; process exit was not fully verified.";
    case "missing_terminal_record":
      return "Provider ended without a terminal result. Reconcile this turn before retrying.";
    case "process_exit":
      return "Provider process ended without a successful result.";
    case "approval_required":
      return "Provider requested an approval that Commander cannot answer in headless mode.";
    case "provider_result":
      return result.outcome === "failed"
        ? "Provider reported a failed turn."
        : "Provider turn completed.";
  }
}

function emptyResult(
  provider: ProviderId,
  outcome: ProviderRunResult["outcome"],
  evidence: ProviderRunEvidence,
  message: string,
): ProviderRunResult {
  return { provider, outcome, evidence, message };
}

async function* readJsonLines(stream: NodeJS.ReadableStream): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let totalOutputChars = 0;
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    const decoded = typeof chunk === "string" ? chunk : decoder.write(chunk);
    totalOutputChars += decoded.length;
    if (totalOutputChars > MAX_TOTAL_OUTPUT_CHARS) {
      throw new Error("Provider output exceeded its total limit.");
    }
    pending += decoded;
    if (pending.length > MAX_FRAME_CHARS && !pending.includes("\n")) {
      throw new Error("Provider output frame exceeded its limit.");
    }
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      const line = pending.slice(0, newline).replace(/\r$/u, "");
      if (line.length > MAX_FRAME_CHARS)
        throw new Error("Provider output frame exceeded its limit.");
      if (line.length > 0) yield line;
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  }
  pending += decoder.end();
  if (pending.length > MAX_FRAME_CHARS)
    throw new Error("Provider output frame exceeded its limit.");
  if (pending.trim().length > 0) yield pending;
}

function waitForSpawn(child: ReturnType<typeof spawnProcess>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.pid !== undefined) {
      resolve();
      return;
    }
    const onSpawn = () => {
      child.removeListener("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      child.removeListener("spawn", onSpawn);
      reject(error);
    };
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

function waitForClose(child: ReturnType<typeof spawnProcess>): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

type CloseRace =
  | { readonly kind: "closed"; readonly value: Awaited<ReturnType<typeof waitForClose>> }
  | { readonly kind: "timeout" };

function waitForCloseUntilCancellation(
  closePromise: Promise<Awaited<ReturnType<typeof waitForClose>>>,
  cancellationRequested: Promise<void>,
  timeoutMs: number,
): Promise<CloseRace> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = cancellationRequested.then(
    () =>
      new Promise<CloseRace>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
      }),
  );
  return Promise.race([
    closePromise.then((value): CloseRace => ({ kind: "closed", value })),
    timeoutPromise,
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function terminateAfterAbort(
  child: ReturnType<typeof spawnProcess>,
): Promise<Awaited<ReturnType<typeof terminateOwnedProcessTree>>> {
  return terminateOwnedProcessTree(child);
}

export async function runProvider(input: RunProviderInput): Promise<ProviderRunResult> {
  if (!isProviderId(input.provider)) throw new TypeError("Unsupported provider.");
  if (
    typeof input.prompt !== "string" ||
    input.prompt.length === 0 ||
    input.prompt.length > MAX_PROMPT_CHARS
  ) {
    throw new TypeError("Provider prompt must be non-empty and within the supported size limit.");
  }
  if (
    input.permissionProfile !== undefined &&
    !isProviderPermissionProfile(input.permissionProfile)
  ) {
    return emptyResult(
      input.provider,
      "failed",
      "spawn_error",
      "Permission profile must be read-only or workspace-write.",
    );
  }
  if (input.workflowReadOnly !== undefined && typeof input.workflowReadOnly !== "boolean") {
    return emptyResult(
      input.provider,
      "failed",
      "spawn_error",
      "Workflow read-only mode must be a boolean.",
    );
  }
  if (input.fullAccess === true) {
    throw new TypeError("Full access is not exposed by Commander provider adapters.");
  }
  if (input.model !== undefined && !validateProviderModel(input.provider, input.model)) {
    throw new TypeError("Unsupported provider model.");
  }
  if (
    input.reasoningEffort !== undefined &&
    !REASONING_EFFORTS[input.provider].includes(input.reasoningEffort) &&
    !(
      input.provider === "antigravity" &&
      input.model &&
      antigravityModelAliases([input.model]).some(
        (alias) => alias.effortModels?.[input.reasoningEffort!] === input.model,
      )
    )
  ) {
    throw new TypeError("Unsupported provider reasoning effort.");
  }
  if (input.sessionId !== undefined && !validSessionId(input.provider, input.sessionId)) {
    throw new TypeError("Invalid provider session reference.");
  }
  const cwd = resolvePath(input.cwd);
  try {
    if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
  } catch {
    return emptyResult(
      input.provider,
      "failed",
      "spawn_error",
      "Provider working directory is unavailable.",
    );
  }
  if (input.signal.aborted) {
    return emptyResult(
      input.provider,
      "cancelled",
      "signal",
      "Provider run cancelled before start.",
    );
  }

  const command = safeExecutable(input.provider, input.executable);
  const invocation = buildInvocation(input);
  try {
    await input.onEvent({ type: "status", status: "starting" });
  } catch {
    return emptyResult(
      input.provider,
      "uncertain",
      "missing_terminal_record",
      "Turn state could not be recorded.",
    );
  }

  const resolvedCommand = resolveProviderExecutable(command, { cwd });
  if (!resolvedCommand) {
    const result = emptyResult(
      input.provider,
      "failed",
      "spawn_error",
      "Provider executable was not available.",
    );
    try {
      await input.onEvent({
        type: "status",
        status: "failed",
        message: genericErrorMessage(result),
      });
    } catch {
      // The result itself remains the spawn evidence.
    }
    return result;
  }

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnProcess(resolvedCommand, invocation.args, {
      cwd,
      ...(input.provider === "claude" && process.env.CLAUDE_CODE_FORWARD_SUBAGENT_TEXT === undefined
        ? { env: { ...process.env, CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: "1" } }
        : {}),
      stdio: ["pipe", "pipe", "pipe"],
      ownProcessGroup: true,
      requireExecutable: true,
    });
  } catch {
    const result = emptyResult(
      input.provider,
      "failed",
      "spawn_error",
      "Provider executable was not available.",
    );
    try {
      await input.onEvent({
        type: "status",
        status: "failed",
        message: genericErrorMessage(result),
      });
    } catch {
      // The result itself remains the spawn evidence.
    }
    return result;
  }

  const closePromise = waitForClose(child);
  const spawnPromise = waitForSpawn(child);
  let capturedStderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    if (capturedStderr.length >= MAX_STDERR_CAPTURE_CHARS) return;
    capturedStderr += chunk.slice(0, MAX_STDERR_CAPTURE_CHARS - capturedStderr.length);
  });

  let sessionId: string | undefined;
  let sessionVerified = input.sessionId === undefined;
  let sessionMismatch = false;
  let terminal: TerminalStatus | undefined;
  let terminalResultEvent: Extract<ProviderEvent, { type: "result" }> | undefined;
  let quotaExhausted = false;
  let approvalBlockedMessage: string | undefined;
  let callbackFailed = false;
  let outputFailed = false;
  let stdinFailed = false;
  let abortRequested = false;
  let terminationPromise: ReturnType<typeof terminateAfterAbort> | undefined;
  let closeObserved = false;
  let exitCode: number | undefined;
  let terminatedTree = false;
  let resolveCancellationRequested!: () => void;
  let cancellationNotified = false;
  const cancellationRequested = new Promise<void>((resolve) => {
    resolveCancellationRequested = resolve;
  });

  const terminate = () => {
    abortRequested = true;
    if (!cancellationNotified) {
      cancellationNotified = true;
      resolveCancellationRequested();
    }
    if (child.pid === undefined) {
      return Promise.resolve({ signalSent: false, treeExited: false, escalated: false });
    }
    if (!terminationPromise) terminationPromise = terminateAfterAbort(child);
    return terminationPromise;
  };
  const onAbort = () => {
    void terminate();
  };
  input.signal.addEventListener("abort", onAbort, { once: true });
  child.stdin?.on("error", () => {
    stdinFailed = true;
    void terminate();
  });

  const credentialRedactor = createProviderCredentialStreamRedactor();
  let latestTextPartId: string | undefined;
  const emit = async (event: ProviderEvent): Promise<void> => {
    const safeEvent = parseProviderEvent(event);
    if (!safeEvent) return;
    if (safeEvent.type === "text_delta") {
      latestTextPartId = safeEvent.partId;
      const text = credentialRedactor.write(safeEvent.text);
      if (text) {
        await input.onEvent({
          type: "text_delta",
          text,
          ...(safeEvent.partId ? { partId: safeEvent.partId } : {}),
        });
      }
      return;
    }
    await input.onEvent(safeEvent);
  };

  const outputPromise = (async () => {
    const accumulator: TextAccumulator = {
      subagents: new SubagentTracker(),
      byItemId: new Map(),
      startedTextParts: new Set(),
      completedTextParts: new Set(),
      streamedMessageIds: new Set(),
      emittedAssistantMessageIds: new Set(),
      activeClaudeMessageId: "claude-message-0",
      nextClaudeMessageId: 1,
    };
    try {
      for await (const line of readJsonLines(child.stdout)) {
        let frame: unknown;
        try {
          frame = JSON.parse(line);
        } catch {
          outputFailed = true;
          await terminate();
          return;
        }
        const parsed = parseProviderFrame(input.provider, frame, accumulator);
        quotaExhausted ||= parsed.quotaExhausted === true;
        if (parsed.invalidSessionEvidence) {
          outputFailed = true;
          await terminate();
          return;
        }
        if (parsed.sessionId && parsed.sessionId !== sessionId) {
          if (
            (input.sessionId !== undefined && parsed.sessionId !== input.sessionId) ||
            (sessionId !== undefined && parsed.sessionId !== sessionId)
          ) {
            sessionMismatch = true;
            outputFailed = true;
            await terminate();
            return;
          }
          sessionId = parsed.sessionId;
          sessionVerified = true;
          await emit({ type: "session", sessionId });
        }
        if (parsed.terminal !== undefined) {
          const resultEvent = parsed.events.find(
            (event): event is Extract<ProviderEvent, { type: "result" }> => event.type === "result",
          );
          if (!resultEvent || resultEvent.status !== parsed.terminal) {
            outputFailed = true;
            await terminate();
            return;
          }
          if (terminal !== undefined && terminal !== parsed.terminal) {
            outputFailed = true;
            await terminate();
            return;
          }
          terminal = parsed.terminal;
          terminalResultEvent = resultEvent;
        }
        for (const event of parsed.events) {
          if (event.type === "result") {
            if (parsed.terminal === undefined) {
              outputFailed = true;
              await terminate();
              return;
            }
            continue;
          }
          if (event.type === "approval") {
            approvalBlockedMessage = event.message;
          }
          await emit(event);
        }
      }
    } catch {
      outputFailed = true;
      void terminate();
    }
  })();

  try {
    await spawnPromise;
    if (didProcessFailToSpawn(child)) {
      input.signal.removeEventListener("abort", onAbort);
      await outputPromise;
      await closePromise;
      return emptyResult(
        input.provider,
        "failed",
        "spawn_error",
        "Provider process did not start.",
      );
    }
    if (input.signal.aborted) await terminate();
    if (!abortRequested) child.stdin.end(invocation.stdin);
  } catch {
    if (didProcessFailToSpawn(child)) {
      input.signal.removeEventListener("abort", onAbort);
      await outputPromise;
      await closePromise;
      return emptyResult(
        input.provider,
        "failed",
        "spawn_error",
        "Provider executable could not be started.",
      );
    }
    callbackFailed = true;
    await terminate();
    child.stdin.destroy();
  }

  const closed = await waitForCloseUntilCancellation(closePromise, cancellationRequested, 4_000);
  if (closed.kind === "timeout") {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
    input.signal.removeEventListener("abort", onAbort);
    const termination = terminationPromise ? await terminationPromise : undefined;
    const result = emptyResult(
      input.provider,
      "uncertain",
      "signal",
      "Cancellation was requested, but process exit could not be verified.",
    );
    try {
      await input.onEvent({
        type: "status",
        status: "uncertain",
        message: genericErrorMessage(result),
      });
    } catch {
      // Preserve the uncertainty result when durable event delivery is unavailable.
    }
    void outputPromise;
    void termination;
    return result;
  }
  closeObserved = true;
  exitCode = closed.value.code === null ? undefined : closed.value.code;

  input.signal.removeEventListener("abort", onAbort);
  await outputPromise;
  const remainingText = credentialRedactor.flush();
  if (remainingText) {
    try {
      await input.onEvent({
        type: "text_delta",
        text: remainingText,
        ...(latestTextPartId ? { partId: latestTextPartId } : {}),
      });
    } catch {
      callbackFailed = true;
    }
  }
  if (terminationPromise) terminatedTree = (await terminationPromise).treeExited;
  if (
    !approvalBlockedMessage &&
    capturedStderr.length > 0 &&
    APPROVAL_STDERR_PATTERN.test(capturedStderr)
  ) {
    const safeLine = redactProviderCredentials(
      capturedStderr
        .split(/\r?\n/u)
        .find((line) => APPROVAL_STDERR_PATTERN.test(line))
        ?.trim() ?? "Provider soft-denied an action that required interactive approval.",
    ).slice(0, 1000);
    approvalBlockedMessage = safeLine;
    try {
      await emit({ type: "approval", state: "denied", message: safeLine });
    } catch {
      callbackFailed = true;
    }
  }
  if (input.provider === "antigravity") {
    quotaExhausted ||= antigravityQuotaFromStderr(capturedStderr);
  }

  let result: ProviderRunResult;
  if (stdinFailed) {
    result = emptyResult(
      input.provider,
      "uncertain",
      "process_exit",
      "The provider input stream closed before prompt delivery was confirmed. Reconcile this turn before retrying.",
    );
  } else if (callbackFailed || outputFailed || sessionMismatch) {
    result = emptyResult(
      input.provider,
      "uncertain",
      "missing_terminal_record",
      "Provider output could not be fully committed. Reconcile this turn before retrying.",
    );
  } else if (input.sessionId !== undefined && !sessionVerified) {
    result = emptyResult(
      input.provider,
      "uncertain",
      "missing_terminal_record",
      "The provider did not confirm the requested session. Reconcile this turn before retrying.",
    );
  } else if (approvalBlockedMessage) {
    result = {
      provider: input.provider,
      outcome: "failed",
      ...(sessionId ? { sessionId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      evidence: "approval_required",
      message: approvalBlockedMessage,
    };
  } else if (terminal === "success" && exitCode === 0 && closeObserved) {
    result = {
      provider: input.provider,
      outcome: "completed",
      ...(sessionId ? { sessionId } : {}),
      exitCode,
      evidence: "provider_result",
    };
  } else if (terminal === "error") {
    result = {
      provider: input.provider,
      outcome: "failed",
      ...(sessionId ? { sessionId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      evidence: "provider_result",
      ...(quotaExhausted ? { quotaExhausted: true } : {}),
      message: "Provider reported a failed turn.",
    };
  } else if (abortRequested && closeObserved && terminatedTree) {
    result = {
      provider: input.provider,
      outcome: "cancelled",
      ...(sessionId ? { sessionId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      evidence: "signal",
      message: "Provider cancellation was observed and its process tree exited.",
    };
  } else if (abortRequested) {
    result = emptyResult(
      input.provider,
      "uncertain",
      "signal",
      "Cancellation was requested, but process exit was not fully verified.",
    );
  } else if (terminal === "success" || (exitCode !== undefined && exitCode !== 0)) {
    result = {
      provider: input.provider,
      outcome: "uncertain",
      ...(sessionId ? { sessionId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      evidence: "process_exit",
      message:
        "Provider process exit conflicted with turn completion evidence. Reconcile this turn before retrying.",
    };
  } else {
    result = {
      provider: input.provider,
      outcome: "uncertain",
      ...(sessionId ? { sessionId } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      evidence: "missing_terminal_record",
      message: "Provider ended without a terminal result. Reconcile this turn before retrying.",
    };
  }

  try {
    if (terminalResultEvent && result.evidence === "provider_result") {
      await emit(terminalResultEvent);
    }
    await input.onEvent({
      type: "status",
      status: result.outcome,
      message: result.message ?? genericErrorMessage(result),
    });
  } catch {
    return emptyResult(
      input.provider,
      "uncertain",
      "missing_terminal_record",
      "Terminal turn state could not be committed.",
    );
  }
  return result;
}
