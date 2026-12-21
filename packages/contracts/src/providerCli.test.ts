import { describe, expect, it } from "vitest";
import {
  isProviderEvent,
  isProviderProbe,
  isProviderRunResult,
  isProviderUsage,
  parseProviderEvent,
} from "./providerCli";

describe("provider CLI contracts", () => {
  it("only keeps bounded subagent identifiers, states and explicit chat messages", () => {
    const agent = { id: "toolu_123", state: "started", name: "Explore" };
    const project = (fields: object) =>
      parseProviderEvent({ type: "subagent", agent: { ...agent, ...fields } });
    expect(project({ access_token: "private", text: "ignored" })).toEqual({
      type: "subagent",
      agent,
    });
    expect(project({ id: "../escape" })).toBeNull();
    expect(project({ state: "message", text: "missing role" })).toBeNull();
    expect(project({ state: "message", role: "user", text: "x".repeat(4097) })).toBeNull();
    expect(project({ state: "unknown" })).toBeNull();
  });

  it("accepts the declared provider metadata without credential fields", () => {
    const probe = {
      provider: "antigravity",
      executable: "agy",
      installed: true,
      version: "1.5.22",
      authentication: "authenticated",
      models: ["gemini-4-neon-high"],
      capabilities: { start: true, resume: true, stop: true, usage: true, fullAccess: true },
    };

    expect(isProviderProbe(probe)).toBe(true);
    expect("credential" in probe).toBe(false);
  });

  it("validates provider model aliases before publishing selector metadata", () => {
    const probe = {
      provider: "claude",
      installed: true,
      authentication: "authenticated",
      models: [],
      capabilities: {
        start: true,
        resume: true,
        stop: true,
        usage: true,
        fullAccess: false,
        modelAliases: [{ id: "opus", label: "Opus" }],
      },
    };

    expect(isProviderProbe(probe)).toBe(true);
    expect(
      isProviderProbe({
        ...probe,
        capabilities: { ...probe.capabilities, modelAliases: [{ id: "--unsafe", label: "Model" }] },
      }),
    ).toBe(false);
  });

  it("rejects providers and result states outside the declared boundary", () => {
    expect(
      isProviderProbe({
        provider: "pi",
        installed: true,
        authentication: "unknown",
        models: [],
        capabilities: { start: true, resume: false, stop: true, usage: false, fullAccess: false },
      }),
    ).toBe(false);
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "success",
        evidence: "clean_exit",
      }),
    ).toBe(false);
  });

  it("accepts sanitized tool and result evidence plus bounded usage", () => {
    expect(isProviderEvent({ type: "tool", kind: "command", state: "started" })).toBe(true);
    const result = parseProviderEvent({
      type: "result",
      status: "success",
      usage: { input_tokens: 12, output_tokens: 3, access_token: "must not survive" },
    });
    expect(result).toEqual({
      type: "result",
      status: "success",
      usage: { inputTokens: 12, outputTokens: 3 },
    });
    expect(parseProviderEvent({ type: "auth_exchange", access_token: "must not survive" })).toBe(
      null,
    );
    expect(parseProviderEvent({ type: "usage", usage: { cache_read_tokens: 9 } })).toEqual({
      type: "usage",
      usage: { cachedInputTokens: 9 },
    });
    expect(
      isProviderUsage({
        provider: "antigravity",
        supported: true,
        observedAt: new Date().toISOString(),
        windows: [{ label: "daily", usedPercent: 70 }],
      }),
    ).toBe(true);
    expect(
      isProviderUsage({
        provider: "antigravity",
        supported: true,
        observedAt: new Date().toISOString(),
        windows: [{ label: "daily", usedPercent: 101 }],
      }),
    ).toBe(false);
  });

  it("rejects completion without terminal provider evidence or with a nonzero exit", () => {
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "completed",
        evidence: "process_exit",
        exitCode: 0,
      }),
    ).toBe(false);
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "completed",
        evidence: "provider_result",
      }),
    ).toBe(false);
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "completed",
        evidence: "provider_result",
        exitCode: 2,
      }),
    ).toBe(false);
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "completed",
        evidence: "provider_result",
        exitCode: 0,
      }),
    ).toBe(true);
  });

  it("keeps quota exhaustion tied to provider-result failure evidence", () => {
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "failed",
        evidence: "provider_result",
        quotaExhausted: true,
      }),
    ).toBe(true);
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "uncertain",
        evidence: "process_exit",
        quotaExhausted: true,
      }),
    ).toBe(false);
    expect(
      isProviderRunResult({
        provider: "codex",
        outcome: "failed",
        evidence: "provider_result",
        quotaExhausted: "yes",
      }),
    ).toBe(false);
  });
});
