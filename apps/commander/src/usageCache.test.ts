import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderId, ProviderUsage } from "../../../packages/contracts/src/providerCli.ts";
import { quotaCountdown } from "../../../packages/shared/src/usageDisplay.ts";
import { openCommander } from "./dispatcher.ts";
import { parseCliInput } from "./cli.ts";

const homes: string[] = [];
function setup() {
  const home = mkdtempSync(join(tmpdir(), "commander-usage-test-"));
  homes.push(home);
  vi.stubEnv("CODEX_HOME", join(home, "blank-profile"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-02T03:04:05Z"));
  const fetch = vi.fn(
    async (provider: ProviderId): Promise<ProviderUsage> => ({
      provider,
      observedAt: new Date().toISOString(),
      supported: true,
      windows: [
        { label: "5h", usedPercent: 35, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
      ],
    }),
  );
  return { fetch, open: () => openCommander({ home, providers: { getProviderUsage: fetch } }) };
}
const command = { type: "providers.usage", provider: "codex" } as const;
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("quota cache", () => {
  it("previews only the current profile without probing or extending freshness", async () => {
    const { open, fetch } = setup();
    const commander = open();
    const preview = { ...command, cacheOnly: true };
    try {
      expect(await commander.dispatch(preview)).toMatchObject({
        value: { usage: { windows: [] } },
      });
      expect(fetch).not.toHaveBeenCalled();
      await commander.dispatch(command);
      expect(await commander.dispatch(preview)).toMatchObject({
        value: { usage: { source: "cached" } },
      });
      vi.setSystemTime(Date.now() + 301000);
      expect(await commander.dispatch(preview)).toMatchObject({
        value: { usage: { source: "stale", windows: [{ remainingPercent: 65 }] } },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      await commander.dispatch(command);
      expect(fetch).toHaveBeenCalledTimes(2);
      vi.stubEnv("CODEX_HOME", join(homes[0]!, "other"));
      expect(await commander.dispatch(preview)).toMatchObject({
        value: { usage: { windows: [] } },
      });
      expect(await commander.dispatch({ ...preview, refresh: true })).toMatchObject({ ok: false });
    } finally {
      await commander.close();
    }
  });
  it("coalesces reads, preserves timestamps on failure, retries and replaces removed buckets", async () => {
    const { open, fetch } = setup();
    const commander = open();
    try {
      const [a, b] = await Promise.all([commander.dispatch(command), commander.dispatch(command)]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(a).toMatchObject({
        ok: true,
        value: {
          usage: { source: "live", windows: [{ remainingPercent: 65, resetInSeconds: 3600 }] },
        },
      });
      expect(b).toMatchObject({ ok: true, value: { usage: { source: "live" } } });
      vi.setSystemTime(Date.now() + 299000);
      expect(await commander.dispatch(command)).toMatchObject({
        value: { usage: { source: "cached", windows: [{ resetInSeconds: 3301 }] } },
      });
      vi.setSystemTime(Date.now() + 1000);
      fetch.mockRejectedValueOnce(new Error("private provider failure"));
      const stale = await commander.dispatch(command);
      expect(stale).toMatchObject({
        value: {
          usage: {
            source: "stale",
            observedAt: "2030-01-02T03:04:05.000Z",
            windows: [{ remainingPercent: 65 }],
          },
        },
      });
      expect(JSON.stringify(stale)).not.toContain("private provider failure");
      expect(await commander.dispatch(command)).toMatchObject({
        value: { usage: { source: "stale" } },
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 60000);
      fetch.mockResolvedValueOnce({
        provider: "codex",
        observedAt: new Date().toISOString(),
        supported: true,
        windows: [{ label: "Weekly", usedPercent: 100 }],
      });
      expect(await commander.dispatch(command)).toMatchObject({
        value: { usage: { source: "live", windows: [{ label: "Weekly", remainingPercent: 0 }] } },
      });
      expect(await commander.dispatch({ ...command, refresh: "true" })).toMatchObject({
        ok: false,
      });
    } finally {
      await commander.close();
    }
  });

  it("does not share reports across profiles, providers or failed first reads", async () => {
    const { open, fetch } = setup();
    const commander = open();
    try {
      await commander.dispatch(command);
      vi.stubEnv("CODEX_HOME", join(homes[0]!, "other-profile"));
      fetch.mockRejectedValue(new Error("provider unavailable"));
      for (const provider of ["codex", "antigravity", "claude"]) {
        expect(await commander.dispatch({ ...command, provider })).toMatchObject({
          value: { usage: { source: "unavailable", supported: false, windows: [] } },
        });
      }
    } finally {
      await commander.close();
    }
  });

  it("bypasses a fresh cache at reset and never invents replenishment", async () => {
    const { open, fetch } = setup();
    const reset = new Date(Date.now() + 30_000).toISOString();
    fetch.mockResolvedValueOnce({
      provider: "codex",
      supported: true,
      observedAt: new Date().toISOString(),
      windows: [{ label: "Short", usedPercent: 98, resetsAt: reset }],
    });
    const commander = open();
    try {
      await commander.dispatch(command);
      expect(quotaCountdown(reset)).toBe("Resets in 30s");
      vi.setSystemTime(Date.now() + 30_000);
      fetch.mockResolvedValueOnce({
        provider: "codex",
        supported: false,
        observedAt: new Date().toISOString(),
        windows: [],
      });
      expect(await commander.dispatch(command)).toMatchObject({
        value: {
          usage: { source: "stale", windows: [{ resetInSeconds: 0, remainingPercent: 2 }] },
        },
      });
      expect(quotaCountdown(reset)).toContain("Reset time passed");
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await commander.close();
    }
  });

  it("accepts explicit refresh only for usage", async () => {
    expect(
      await parseCliInput(["provider", "usage", "codex", "--refresh", "--json"], async () => ""),
    ).toEqual({ command: { ...command, refresh: true }, json: true });
    await expect(
      parseCliInput(["provider", "probe", "codex", "--refresh"], async () => ""),
    ).rejects.toThrow();
  });
});
