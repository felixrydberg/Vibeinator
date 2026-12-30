import { describe, expect, it } from "vitest";
import { autoUsed, replyLabel, threadRoute, type ModelChoice, type TurnRoute } from "./route.ts";

const opus: TurnRoute = { provider: "claude", model: "opus", reasoningEffort: "high" };
const auto: TurnRoute = {
  provider: "claude",
  model: null,
  used: { model: "claude-opus-5-5", reasoningEffort: "medium" },
};
const fresh: ModelChoice = { provider: "codex", model: "", reasoningEffort: "" };
const choice = (model: string, reasoningEffort: ModelChoice["reasoningEffort"]): ModelChoice => ({
  provider: "claude",
  model,
  reasoningEffort,
});

describe("thread route", () => {
  it("prefers the running turn, then the unsent pick, then the latest turn", () => {
    const pick = choice("sonnet", "low");
    expect(threadRoute(auto, pick, opus, fresh)).toEqual(choice("", ""));
    expect(threadRoute(undefined, pick, opus, fresh)).toEqual(pick);
    expect(threadRoute(undefined, undefined, opus, fresh)).toEqual(choice("opus", "high"));
    expect(threadRoute(undefined, undefined, auto, fresh)).toEqual(choice("", ""));
    expect(threadRoute(undefined, undefined, undefined, fresh)).toEqual(fresh);
    expect(threadRoute(undefined, undefined, { provider: "unknown", model: "x" }, fresh)).toEqual(
      fresh,
    );
  });
});

describe("what Auto used", () => {
  it("is only said for a part that was left to the same provider", () => {
    expect(autoUsed([auto, opus], choice("", ""))).toEqual({
      model: "claude-opus-5-5",
      effort: "medium",
    });
    expect(autoUsed([auto], choice("opus", ""))).toEqual({ model: undefined, effort: undefined });
    expect(autoUsed([auto], fresh)).toEqual({ model: undefined, effort: undefined });
    // The latest Auto turn reported nothing, so nothing older is passed off as current.
    expect(autoUsed([auto, { provider: "claude", model: null }], choice("", ""))).toEqual({
      model: undefined,
      effort: undefined,
    });
  });

  it("names the model the reply used", () => {
    expect(replyLabel(auto)).toBe("Claude · Opus 5.5 · Medium effort");
    expect(
      replyLabel({
        provider: "antigravity",
        model: null,
        used: { model: "gemini-4-neon-high", reasoningEffort: "high" },
      }),
    ).toBe("Antigravity · Gemini 4 Neon · High effort");
    expect(replyLabel({ provider: "codex", model: null })).toBe("Codex");
    expect(replyLabel({ provider: "claude", model: "claude-haiku-4-5-20251001" })).toBe(
      "Claude · Haiku 4.5",
    );
    expect(replyLabel({ provider: "claude", model: "claude-sonnet-4-20250514" })).toBe(
      "Claude · Sonnet 4",
    );
  });
});
