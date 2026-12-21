import { describe, expect, it } from "vitest";
import { cacheHitPercent, chatTokenSummary, chatTokenText } from "./usageDisplay.ts";

const usage = {
  totalTokens: 140,
  reportedTurns: 2,
  turnCount: 2,
  input: { tokens: 100, reportedTurns: 2 },
  output: { tokens: 40, reportedTurns: 2 },
  cachedInput: { tokens: 60, reportedTurns: 2 },
  outputRate: { tokensPerSecond: 1.8, measuredTurns: 2 },
};

describe("chat token usage display", () => {
  it("keeps the footer summary compact and adds cache hit only with full coverage", () => {
    const compactAmount = new Intl.NumberFormat(undefined, {
      notation: "compact",
      maximumFractionDigits: 1,
    });
    expect(chatTokenSummary({ ...usage, totalTokens: 999 })).toBe("999 tok · Cache hit 60%");
    expect(chatTokenSummary({ ...usage, totalTokens: 1_000 })).toBe("1k tok · Cache hit 60%");
    expect(chatTokenSummary({ ...usage, totalTokens: 1_234 })).toBe(
      `${compactAmount.format(1_234).replace(/K$/u, "k")} tok · Cache hit 60%`,
    );
    expect(chatTokenSummary(usage)).toBe("140 tok · Cache hit 60%");
    expect(chatTokenSummary({ ...usage, totalTokens: 100_000 })).toBe("100k tok · Cache hit 60%");
    expect(chatTokenSummary({ ...usage, totalTokens: 1_000_000 })).toBe("1M tok · Cache hit 60%");
    expect(chatTokenSummary({ ...usage, totalTokens: 1_000_000_000 })).toBe(
      "1B tok · Cache hit 60%",
    );
    expect(chatTokenSummary({ ...usage, totalTokens: 1_000_000_000_000 })).toBe(
      "1T tok · Cache hit 60%",
    );
    expect(chatTokenSummary({ ...usage, totalTokens: 74_000 })).toBe("74k tok · Cache hit 60%");
    expect(chatTokenSummary({ ...usage, totalTokens: 999_999 })).toBe("1M tok · Cache hit 60%");
    expect(
      chatTokenSummary({
        ...usage,
        totalTokens: 8_445_035,
        input: { tokens: 8_387_717, reportedTurns: 2 },
        cachedInput: { tokens: 8_228_736, reportedTurns: 2 },
      }),
    ).toBe(`${compactAmount.format(8_445_035).replace(/K$/u, "k")} tok · Cache hit 98%`);
    expect(chatTokenSummary({ ...usage, input: { tokens: 100, reportedTurns: 1 } })).toBe(
      "140 tok",
    );
  });

  it("preserves the CLI total and partial turn coverage", () => {
    const rate = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(1.8);
    expect(chatTokenText({ ...usage, reportedTurns: 1 })).toBe(
      `140 tokens · 100 input · 40 output · 60 cached · 40 uncached input · ${rate} output tok/s turn avg (2 turns) · 1/2 turns`,
    );
  });

  it("includes the cache split in the CLI usage overview", () => {
    expect(chatTokenText(usage)).toContain("60 cached · 40 uncached input");
  });

  it("only calculates cache hit with whole-chat input and cache coverage", () => {
    expect(cacheHitPercent(usage)).toBe(60);
    expect(cacheHitPercent({ ...usage, input: { tokens: 100, reportedTurns: 1 } })).toBeNull();
    expect(cacheHitPercent({ ...usage, cachedInput: { tokens: 30, reportedTurns: 1 } })).toBeNull();
  });
});
