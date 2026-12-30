export const PROVIDER_IDS = ["codex", "claude", "antigravity"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export const PROVIDER_PERMISSION_PROFILES = ["read-only", "auto", "workspace-write"] as const;
export type ProviderPermissionProfile = (typeof PROVIDER_PERMISSION_PROFILES)[number];

export const PROVIDER_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ProviderReasoningEffort = (typeof PROVIDER_REASONING_EFFORTS)[number];

const reasoningEffortSet = new Set<string>(PROVIDER_REASONING_EFFORTS);

export function isProviderReasoningEffort(value: unknown): value is ProviderReasoningEffort {
  return typeof value === "string" && reasoningEffortSet.has(value);
}

export interface ProviderModelAlias {
  readonly id: string;
  readonly label: string;
  readonly effortModels?: Partial<Record<ProviderReasoningEffort, string>>;
  readonly defaultEffort?: ProviderReasoningEffort;
}

export type ProviderAuthenticationStatus =
  | "authenticated"
  | "unauthenticated"
  | "unknown"
  | "unsupported";

export interface ProviderCapabilities {
  readonly start: true;
  readonly resume: boolean;
  readonly stop: true;
  readonly usage: boolean;
  readonly fullAccess: boolean;
  readonly modelAliases?: ReadonlyArray<ProviderModelAlias>;
  readonly reasoningEfforts?: ReadonlyArray<ProviderReasoningEffort>;
}

export interface ProviderPstackStatus {
  readonly installed: boolean;
  readonly path: string | null;
}

export interface ProviderProbe {
  readonly provider: ProviderId;
  readonly executable?: string;
  readonly installed: boolean;
  readonly version?: string;
  readonly authentication: ProviderAuthenticationStatus;
  readonly models: ReadonlyArray<string>;
  readonly capabilities: ProviderCapabilities;
  readonly pstack?: ProviderPstackStatus;
}

export interface ProviderUsageWindow {
  readonly label: string;
  readonly usedPercent?: number;
  readonly remaining?: number;
  readonly limit?: number;
  readonly resetsAt?: string;
}

export interface ProviderUsage {
  readonly provider: ProviderId;
  readonly supported: boolean;
  readonly observedAt: string;
  readonly windows: ReadonlyArray<ProviderUsageWindow>;
  readonly message?: string;
}

export interface ProviderUsageTotals {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly thinkingTokens?: number;
  readonly totalTokens?: number;
}

export type ProviderSubagent =
  | {
      readonly id: string;
      readonly state: "started" | "completed" | "failed";
      readonly name?: string;
    }
  | {
      readonly id: string;
      readonly state: "message";
      readonly role: "user" | "assistant";
      readonly text: string;
    };

export function isProviderSubagentId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(value);
}

export type ProviderEvent =
  | { readonly type: "subagent"; readonly agent: ProviderSubagent }
  | { readonly type: "text_part"; readonly partId: string; readonly state: "started" | "completed" }
  | { readonly type: "text_delta"; readonly text: string; readonly partId?: string }
  | { readonly type: "session"; readonly sessionId: string }
  | {
      readonly type: "status";
      readonly status: "starting" | "running" | "completed" | "failed" | "cancelled" | "uncertain";
      readonly message?: string;
    }
  | {
      readonly type: "tool";
      readonly kind: "command" | "file" | "search" | "other";
      readonly state: "started" | "completed" | "failed";
      readonly target?: string;
    }
  | {
      readonly type: "approval";
      readonly state: "required" | "denied";
      readonly message: string;
      readonly tool?: string;
    }
  | {
      readonly type: "result";
      readonly status: "success" | "error";
      readonly usage?: ProviderUsageTotals;
    }
  | { readonly type: "usage"; readonly usage: ProviderUsageTotals };

export type ProviderRunOutcome = "completed" | "failed" | "cancelled" | "uncertain";
export type ProviderRunEvidence =
  | "provider_result"
  | "process_exit"
  | "signal"
  | "spawn_error"
  | "missing_terminal_record"
  | "approval_required";

export interface ProviderRunResult {
  readonly provider: ProviderId;
  readonly outcome: ProviderRunOutcome;
  readonly sessionId?: string;
  readonly exitCode?: number;
  readonly evidence: ProviderRunEvidence;
  /** Present only when the provider emitted a documented structured quota error. */
  readonly quotaExhausted?: boolean;
  readonly message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
}

export function isProviderPermissionProfile(value: unknown): value is ProviderPermissionProfile {
  return (
    typeof value === "string" && (PROVIDER_PERMISSION_PROFILES as readonly string[]).includes(value)
  );
}

function parseUsageTotals(value: unknown): ProviderUsageTotals | undefined {
  if (!isRecord(value)) return undefined;
  const usage: {
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    thinkingTokens?: number;
    totalTokens?: number;
  } = {};
  for (const [source, target] of [
    ["inputTokens", "inputTokens"],
    ["input_tokens", "inputTokens"],
    ["outputTokens", "outputTokens"],
    ["output_tokens", "outputTokens"],
    ["cachedInputTokens", "cachedInputTokens"],
    ["cached_input_tokens", "cachedInputTokens"],
    ["cache_read_tokens", "cachedInputTokens"],
    ["thinkingTokens", "thinkingTokens"],
    ["thinking_tokens", "thinkingTokens"],
    ["totalTokens", "totalTokens"],
    ["total_tokens", "totalTokens"],
  ] as const) {
    const raw = value[source];
    if (usage[target] === undefined && isTokenCount(raw)) usage[target] = raw;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** Projects provider stream data onto credential-safe Commander records. */
export function parseProviderEvent(value: unknown): ProviderEvent | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  switch (value.type) {
    case "subagent": {
      const agent = value.agent;
      if (!isRecord(agent)) return null;
      const { id, state, name, role, text } = agent;
      if (!isProviderSubagentId(id)) return null;
      if (state !== "started" && state !== "completed" && state !== "failed" && state !== "message")
        return null;
      if (name !== undefined && (!isNonEmptyString(name) || name.length > 128)) return null;
      if (state === "message") {
        if ((role !== "user" && role !== "assistant") || !isNonEmptyString(text)) return null;
        return { type: "subagent", agent: { id, state, role, text } };
      }
      return { type: "subagent", agent: { id, state, ...(name ? { name } : {}) } };
    }
    case "text_part":
      return isNonEmptyString(value.partId) &&
        value.partId.length <= 256 &&
        (value.state === "started" || value.state === "completed")
        ? { type: "text_part", partId: value.partId, state: value.state }
        : null;
    case "text_delta":
      if (typeof value.text !== "string") return null;
      if (value.partId === undefined) return { type: "text_delta", text: value.text };
      return isNonEmptyString(value.partId) && value.partId.length <= 256
        ? { type: "text_delta", text: value.text, partId: value.partId }
        : null;
    case "session":
      return isNonEmptyString(value.sessionId)
        ? { type: "session", sessionId: value.sessionId }
        : null;
    case "status": {
      const statuses = ["starting", "running", "completed", "failed", "cancelled", "uncertain"];
      if (!statuses.includes(String(value.status))) return null;
      return {
        type: "status",
        status: value.status as Extract<ProviderEvent, { type: "status" }>["status"],
        ...(typeof value.message === "string" ? { message: value.message } : {}),
      };
    }
    case "tool": {
      const kinds = ["command", "file", "search", "other"];
      const states = ["started", "completed", "failed"];
      if (!kinds.includes(String(value.kind)) || !states.includes(String(value.state))) return null;
      return {
        type: "tool",
        kind: value.kind as Extract<ProviderEvent, { type: "tool" }>["kind"],
        state: value.state as Extract<ProviderEvent, { type: "tool" }>["state"],
        ...(isNonEmptyString(value.target) ? { target: value.target } : {}),
      };
    }
    case "approval": {
      if (value.state !== "required" && value.state !== "denied") return null;
      if (!isNonEmptyString(value.message)) return null;
      return {
        type: "approval",
        state: value.state,
        message: value.message,
        ...(isNonEmptyString(value.tool) ? { tool: value.tool } : {}),
      };
    }
    case "result": {
      if (value.status !== "success" && value.status !== "error") return null;
      const usage = parseUsageTotals(value.usage);
      return { type: "result", status: value.status, ...(usage ? { usage } : {}) };
    }
    case "usage": {
      const usage = parseUsageTotals(value.usage);
      return usage ? { type: "usage", usage } : null;
    }
    default:
      return null;
  }
}

export function isProviderEvent(value: unknown): value is ProviderEvent {
  return parseProviderEvent(value) !== null;
}

export function isProviderProbe(value: unknown): value is ProviderProbe {
  if (!isRecord(value) || !isProviderId(value.provider) || !isRecord(value.capabilities))
    return false;
  const modelAliases = value.capabilities.modelAliases;
  return (
    typeof value.installed === "boolean" &&
    (value.executable === undefined || isNonEmptyString(value.executable)) &&
    (value.version === undefined || isNonEmptyString(value.version)) &&
    ["authenticated", "unauthenticated", "unknown", "unsupported"].includes(
      String(value.authentication),
    ) &&
    Array.isArray(value.models) &&
    value.models.every(isNonEmptyString) &&
    value.capabilities.start === true &&
    typeof value.capabilities.resume === "boolean" &&
    value.capabilities.stop === true &&
    typeof value.capabilities.usage === "boolean" &&
    typeof value.capabilities.fullAccess === "boolean" &&
    (modelAliases === undefined ||
      (Array.isArray(modelAliases) && modelAliases.every(isProviderModelAlias))) &&
    (value.capabilities.reasoningEfforts === undefined ||
      (Array.isArray(value.capabilities.reasoningEfforts) &&
        value.capabilities.reasoningEfforts.every(isProviderReasoningEffort)))
  );
}

function isProviderModelAlias(value: unknown): value is ProviderModelAlias {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(value.id) ||
    !isNonEmptyString(value.label) ||
    value.label.length > 128
  )
    return false;
  const effortModels = value.effortModels;
  if (
    effortModels !== undefined &&
    (!isRecord(effortModels) ||
      !Object.entries(effortModels).every(
        ([effort, model]) =>
          isProviderReasoningEffort(effort) &&
          typeof model === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(model),
      ))
  )
    return false;
  return (
    value.defaultEffort === undefined ||
    (isProviderReasoningEffort(value.defaultEffort) &&
      isRecord(effortModels) &&
      typeof effortModels[value.defaultEffort] === "string")
  );
}

export function isProviderUsage(value: unknown): value is ProviderUsage {
  if (!isRecord(value) || !isProviderId(value.provider) || !isNonEmptyString(value.observedAt)) {
    return false;
  }
  return (
    typeof value.supported === "boolean" &&
    Number.isFinite(Date.parse(value.observedAt)) &&
    Array.isArray(value.windows) &&
    value.windows.length <= 100 &&
    value.windows.every(
      (window: unknown) =>
        isRecord(window) &&
        isNonEmptyString(window.label) &&
        window.label.length <= 120 &&
        (window.usedPercent !== undefined || window.remaining !== undefined) &&
        (window.remaining === undefined ||
          (typeof window.remaining === "number" &&
            Number.isFinite(window.remaining) &&
            window.remaining >= 0)) &&
        (window.limit === undefined ||
          (typeof window.limit === "number" &&
            Number.isFinite(window.limit) &&
            window.limit > 0)) &&
        (window.usedPercent === undefined ||
          (typeof window.usedPercent === "number" &&
            window.usedPercent >= 0 &&
            window.usedPercent <= 100)) &&
        (window.resetsAt === undefined ||
          (isNonEmptyString(window.resetsAt) && Number.isFinite(Date.parse(window.resetsAt)))),
    ) &&
    (value.message === undefined || isNonEmptyString(value.message))
  );
}

export function isProviderRunResult(value: unknown): value is ProviderRunResult {
  if (!isRecord(value) || !isProviderId(value.provider)) return false;
  if (
    !["completed", "failed", "cancelled", "uncertain"].includes(String(value.outcome)) ||
    ![
      "provider_result",
      "process_exit",
      "signal",
      "spawn_error",
      "missing_terminal_record",
      "approval_required",
    ].includes(String(value.evidence)) ||
    (value.sessionId !== undefined && !isNonEmptyString(value.sessionId)) ||
    (value.exitCode !== undefined && !Number.isSafeInteger(value.exitCode)) ||
    (value.quotaExhausted !== undefined && typeof value.quotaExhausted !== "boolean") ||
    (value.message !== undefined && !isNonEmptyString(value.message))
  ) {
    return false;
  }

  if (
    value.quotaExhausted === true &&
    (value.outcome !== "failed" || value.evidence !== "provider_result")
  ) {
    return false;
  }

  switch (value.outcome) {
    case "completed":
      return value.evidence === "provider_result" && value.exitCode === 0;
    case "failed":
      return (
        value.evidence === "provider_result" ||
        value.evidence === "spawn_error" ||
        value.evidence === "approval_required"
      );
    case "cancelled":
      return value.evidence === "signal";
    case "uncertain":
      return (
        value.evidence !== "provider_result" &&
        value.evidence !== "spawn_error" &&
        value.evidence !== "approval_required"
      );
    default:
      return false;
  }
}
