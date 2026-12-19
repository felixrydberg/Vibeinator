import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type {
  ProviderId,
  ProviderUsageWindow,
} from "../../../../packages/contracts/src/providerCli.ts";
import { redactProviderCredentials } from "../../../../packages/shared/src/providerCredentials.ts";

// Invalidate on profile changes and file-backed login changes without reading credential contents.
export function usageScope(provider: ProviderId, executable?: string): string {
  const home = homedir();
  const marker =
    provider === "codex"
      ? resolve(process.env.CODEX_HOME || resolve(home, ".codex"), "auth.json")
      : provider === "claude"
        ? resolve(process.env.CLAUDE_CONFIG_DIR || resolve(home, ".claude"), ".credentials.json")
        : resolve(
            process.env.GEMINI_CLI_HOME || home,
            ".gemini",
            "antigravity-cli",
            "antigravity-oauth-token",
          );
  let generation = "";
  try {
    const stat = statSync(marker, { throwIfNoEntry: false });
    if (stat) generation = stat.ino + "-" + stat.mtimeMs;
  } catch {
    generation = "unknown";
  }
  return createHash("sha256")
    .update(JSON.stringify([provider, executable, marker, generation]))
    .digest("hex");
}

type Fields = Record<string, unknown>;
function object(value: unknown): Fields | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

function label(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 100 || redactProviderCredentials(value) !== value)
    return;
  return (
    value
      .trim()
      .replace(/[^A-Za-z0-9 ._()/-]/gu, "")
      .trim() || undefined
  );
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function percent(value: unknown): number | undefined {
  const n = number(value);
  return n !== undefined && n <= 100 ? n : undefined;
}

function reset(value: unknown): string | undefined {
  const n = number(value);
  const ms =
    n !== undefined
      ? n < 1e12
        ? n * 1000
        : n
      : typeof value === "string" && /^\d{4}-\d\d-\d\dT/u.test(value)
        ? Date.parse(value)
        : NaN;
  if (Number.isFinite(ms) && ms > 0 && ms < 8.64e15) return new Date(ms).toISOString();
}

function duration(minutes: unknown, fallback: string): string {
  const m = number(minutes);
  if (!m || !Number.isSafeInteger(m)) return fallback;
  if (m === 10080) return "Weekly";
  if (m % 1440 === 0) return `${m / 1440} days`;
  return m % 60 === 0 ? `${m / 60}h` : `${m} min`;
}

function codexWindows(result: Fields): ProviderUsageWindow[] {
  const windows: ProviderUsageWindow[] = [];
  const buckets = object(result.rateLimitsByLimitId);
  const entries =
    buckets && Object.keys(buckets).length
      ? Object.entries(buckets)
      : [["codex", result.rateLimits] as const];
  for (const [key, raw] of entries) {
    const bucket = object(raw);
    if (!bucket) continue;
    const prefix =
      key === "codex" ? "" : (label(bucket.limitName) ?? label(key) ?? "Other") + " · ";
    for (const slot of ["primary", "secondary"]) {
      const row = object(bucket[slot]);
      const usedPercent = percent(row?.usedPercent);
      if (!row || usedPercent === undefined) continue;
      windows.push({
        label:
          prefix + duration(row.windowDurationMins, slot === "primary" ? "Primary" : "Secondary"),
        usedPercent,
        resetsAt: reset(row.resetsAt),
      });
    }
  }
  const credits = object(object(result.rateLimits)?.credits ?? object(buckets?.codex)?.credits);
  if (
    credits &&
    !credits.unlimited &&
    typeof credits.balance === "string" &&
    /^\d+(?:\.\d+)?$/u.test(credits.balance)
  ) {
    const remaining = number(Number(credits.balance));
    if (remaining !== undefined) windows.push({ label: "Credits", remaining });
  }
  return windows;
}

export function codexUsageExchange() {
  let stage: "initialize" | "read" | "done" = "initialize";
  let windows: ProviderUsageWindow[] = [];
  return {
    initial:
      JSON.stringify({
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "commander", title: "Commander", version: "1.0.0" } },
      }) + "\n",
    receive(line: string): string | null | undefined {
      const frame = object(JSON.parse(line));
      if (!frame) throw new Error("Invalid Codex reply");
      if (frame.id === undefined) return;
      const result = object(frame.result);
      if (frame.error) {
        stage = "done";
        windows = [];
        return null;
      }
      if (!result) throw new Error("Codex usage request failed");
      if (stage === "initialize" && frame.id === 1) {
        stage = "read";
        return (
          JSON.stringify({ method: "initialized" }) +
          "\n" +
          JSON.stringify({ method: "account/rateLimits/read", id: 2 }) +
          "\n"
        );
      }
      if (stage === "read" && frame.id === 2) {
        windows = codexWindows(result);
        stage = "done";
        return null;
      }
      throw new Error("Unexpected Codex reply");
    },
    windows: () => (stage === "done" ? windows : []),
  };
}

function claudeWindows(stdout: string): ProviderUsageWindow[] {
  const windows: ProviderUsageWindow[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const frame = object(JSON.parse(line));
    if (frame?.type === "result" && (frame.is_error === true || frame.subtype !== "success"))
      return [];
    if (frame?.type !== "assistant") continue;
    const limits = object(object(frame.usage_report)?.rate_limits)?.limits;
    if (!Array.isArray(limits)) continue;
    for (const raw of limits) {
      const row = object(raw);
      const usedPercent = percent(row?.percent);
      if (!row || usedPercent === undefined) continue;
      const scope = object(row.scope);
      const detail =
        label(object(scope?.model)?.display_name) ?? label(object(scope?.surface)?.display_name);
      const group =
        row.kind === "session"
          ? "Session"
          : row.group === "weekly" || row.kind === "weekly_all" || row.kind === "weekly_scoped"
            ? "Weekly"
            : (label(row.group) ?? label(row.kind) ?? "Plan limit");
      windows.push({
        label: detail ? group + " · " + detail : group,
        usedPercent,
        resetsAt: reset(row.resets_at),
      });
    }
  }
  return windows;
}

function antigravityWindows(value: unknown): ProviderUsageWindow[] {
  const windows: ProviderUsageWindow[] = [];
  function visit(raw: unknown, group?: string, depth = 0) {
    if (depth > 5 || windows.length > 100) return;
    if (Array.isArray(raw)) {
      for (const row of raw) visit(row, group, depth + 1);
      return;
    }
    const row = object(raw);
    if (!row || row.disabled === true || row.status === "ERROR") return;
    if (row.command !== undefined) {
      const command = object(row.command);
      if (command?.name === "usage" || command?.name === "quota")
        visit(command.data, group, depth + 1);
      return;
    }
    const name = label(
      row.displayName ??
        row.display_name ??
        row.label ??
        row.name ??
        row.modelGroup ??
        row.model_group ??
        row.model ??
        row.group ??
        row.bucketId ??
        row.bucket_id,
    );
    const children =
      row.groups ?? row.quotas ?? row.limits ?? row.buckets ?? row.data ?? row.result ?? row.usage;
    if (children && typeof children === "object") {
      visit(children, name ?? group, depth + 1);
      return;
    }
    const used = number(row.used ?? row.usedCount);
    const limit = number(row.limit ?? row.total ?? row.maxCount);
    const remaining =
      number(
        row.remaining ??
          row.remainingCount ??
          row.remaining_count ??
          row.remaining_amount ??
          row.remainingAmount,
      ) ?? (limit && used !== undefined && used <= limit ? limit - used : undefined);
    const left = percent(row.remainingPercent ?? row.remaining_percent ?? row.percent_remaining);
    const fraction = number(row.remainingFraction ?? row.remaining_fraction);
    const usedPercent =
      percent(row.usedPercent ?? row.used_percent ?? row.percent_used) ??
      (left !== undefined
        ? 100 - left
        : fraction !== undefined && fraction <= 1
          ? (1 - fraction) * 100
          : limit && remaining !== undefined && remaining <= limit
            ? 100 * (1 - remaining / limit)
            : undefined);
    if (usedPercent === undefined && remaining === undefined) return;
    const title = [group, name, label(typeof row.limit === "string" ? row.limit : row.window)]
      .filter(Boolean)
      .join(" · ");
    windows.push({
      label: title.slice(0, 120) || "Model quota",
      usedPercent,
      remaining,
      limit: limit || undefined,
      resetsAt: reset(
        row.resetsAt ??
          row.resets_at ??
          row.resetAt ??
          row.reset_at ??
          row.resetTime ??
          row.reset_time,
      ),
    });
  }
  visit(value);
  return windows;
}

export function parseQuota(
  provider: Exclude<ProviderId, "codex">,
  stdout: string,
): ProviderUsageWindow[] {
  return provider === "claude" ? claudeWindows(stdout) : antigravityWindows(JSON.parse(stdout));
}
