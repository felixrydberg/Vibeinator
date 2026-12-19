import type { DatabaseSync } from "node:sqlite";
import type { CommanderProviderUsage } from "../../../packages/contracts/src/commander.ts";
import {
  isProviderUsage,
  type ProviderId,
  type ProviderUsage,
} from "../../../packages/contracts/src/providerCli.ts";
import type { getProviderUsage } from "./providers/index.ts";
import { usageScope } from "./providers/usage.ts";

const FRESH_MS = 5 * 60_000;
const RETRY_MS = 60_000;
type Snapshot = Pick<
  CommanderProviderUsage,
  "source" | "observedAt" | "message" | "supported" | "provider"
> &
  Pick<ProviderUsage, "windows">;
type Saved = { report: ProviderUsage; failedAt?: number };

function savedReport(db: DatabaseSync, provider: ProviderId, scope: string): Saved | undefined {
  const row = db
    .prepare("SELECT evidence_json FROM usage WHERE id=? AND provider=? AND unit='snapshot'")
    .get("quota:" + provider, provider);
  if (typeof row?.evidence_json !== "string") return;
  const saved = JSON.parse(row.evidence_json);
  if (
    saved.scope === scope &&
    isProviderUsage(saved.report) &&
    saved.report.provider === provider &&
    saved.report.supported &&
    saved.report.windows.length
  )
    return saved;
}

function view(report: ProviderUsage, source: Snapshot["source"]): Snapshot {
  return {
    provider: report.provider,
    observedAt: report.observedAt,
    source,
    supported: report.supported,
    windows: report.windows,
    message:
      source === "stale"
        ? "Refresh failed. Showing the last known quota."
        : (report.message ?? null),
  };
}

export function quotaWindows(report: Snapshot): CommanderProviderUsage["windows"] {
  const now = Date.now();
  return report.windows.map(({ label, usedPercent, remaining, limit, resetsAt }) => ({
    label,
    usedPercent,
    remaining,
    limit,
    resetsAt,
    ...(usedPercent !== undefined
      ? { remainingPercent: Number((100 - usedPercent).toFixed(6)) }
      : {}),
    ...(resetsAt
      ? { resetInSeconds: Math.max(0, Math.ceil((Date.parse(resetsAt) - now) / 1000)) }
      : {}),
  }));
}

export function createQuotaReader(db: DatabaseSync, fetchUsage: typeof getProviderUsage) {
  const pending = new Map<string, Promise<Snapshot>>();
  async function refresh(
    provider: ProviderId,
    executable: string | undefined,
    scope: string,
    signal?: AbortSignal,
  ): Promise<Snapshot> {
    const started = Date.now();
    let report: ProviderUsage | undefined;
    try {
      const data = await fetchUsage(provider, executable, signal);
      if (isProviderUsage(data) && data.provider === provider) report = data;
    } catch {
      // The last committed reading survives probe failures. Raw errors can contain credentials.
    }
    signal?.throwIfAborted();
    if (usageScope(provider, executable) !== scope) {
      return view(
        {
          provider,
          supported: false,
          windows: [],
          observedAt: new Date().toISOString(),
          message: "Sign-in changed. Refresh usage again.",
        },
        "unavailable",
      );
    }
    if (!report?.supported || !report.windows.length) {
      const previous = savedReport(db, provider, scope);
      if (previous) {
        db.prepare(
          "UPDATE usage SET evidence_json=json_set(evidence_json,'$.failedAt',?) WHERE id=? AND observed_at=? AND json_extract(evidence_json,'$.scope')=?",
        ).run(Date.now(), "quota:" + provider, previous.report.observedAt, scope);
        return view(previous.report, "stale");
      }
      return view(
        {
          provider,
          supported: false,
          windows: [],
          observedAt: new Date().toISOString(),
          message: report?.message ?? "Could not retrieve quota.",
        },
        "unavailable",
      );
    }
    // A single atomic snapshot replaces all buckets, including removed or renamed limits.
    const normalized: ProviderUsage = {
      provider,
      supported: true,
      observedAt: report.observedAt,
      windows: report.windows.map(({ label, usedPercent, remaining, limit, resetsAt }) => ({
        label,
        usedPercent,
        remaining,
        limit,
        resetsAt,
      })),
    };
    db.prepare(`INSERT INTO usage (id,provider,metric,value,unit,evidence_json,observed_at)
      VALUES (?,?,'quota',?,'snapshot',?,?)
      ON CONFLICT(id) DO UPDATE SET value=excluded.value,evidence_json=excluded.evidence_json,observed_at=excluded.observed_at
      WHERE usage.value<=excluded.value`).run(
      "quota:" + provider,
      provider,
      started,
      JSON.stringify({ scope, report: normalized }),
      normalized.observedAt,
    );
    return view(normalized, "live");
  }

  return async (
    provider: ProviderId,
    executable: string | undefined,
    force = false,
    signal?: AbortSignal,
    cacheOnly = false,
  ): Promise<Snapshot> => {
    signal?.throwIfAborted();
    const scope = usageScope(provider, executable);
    const active = pending.get(scope);
    if (active && !cacheOnly) return active;
    const saved = savedReport(db, provider, scope);
    if (!force && saved) {
      const now = Date.now();
      if (saved.failedAt && now >= saved.failedAt && now - saved.failedAt < RETRY_MS)
        return view(saved.report, "stale");
      const age = now - Date.parse(saved.report.observedAt);
      if (
        !saved.failedAt &&
        age >= 0 &&
        age < FRESH_MS &&
        saved.report.windows.every((w) => !w.resetsAt || Date.parse(w.resetsAt) > now)
      )
        return view(saved.report, "cached");
    }
    if (cacheOnly) {
      if (saved)
        return { ...view(saved.report, "stale"), message: "Showing the last known quota." };
      return {
        provider,
        source: "unavailable",
        supported: false,
        observedAt: new Date().toISOString(),
        windows: [],
        message: null,
      };
    }
    const request = refresh(provider, executable, scope, signal).finally(() =>
      pending.delete(scope),
    );
    pending.set(scope, request);
    return request;
  };
}
