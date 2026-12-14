import { describe, expect, it } from "vitest";
import {
  hasAssistantTextMarker,
  isSyntheticCodexInterruption,
  matchesArchivedModel,
} from "./qualificationGuards.ts";

describe("qualification guards", () => {
  it("rejects both manager-generated Codex interruption terminals", () => {
    expect(isSyntheticCodexInterruption({ reason: "provider-already-idle" })).toBe(true);
    expect(isSyntheticCodexInterruption({ abandonedBy: "turnIdleWatchdog" })).toBe(true);
    expect(isSyntheticCodexInterruption({ abandonedBy: "provider-already-idle" })).toBe(false);
    expect(isSyntheticCodexInterruption({ reason: "provider-error" })).toBe(false);
  });

  it("requires the marker to arrive on the assistant-text stream", () => {
    const base = { threadId: "thread", turnId: "turn", type: "content.delta" };
    expect(
      hasAssistantTextMarker(
        [{ ...base, payload: { streamKind: "reasoning", delta: "HANDOFF_OK" } }],
        { threadId: "thread", turnId: "turn", marker: "HANDOFF_OK" },
      ),
    ).toBe(false);
    expect(
      hasAssistantTextMarker(
        [{ ...base, payload: { streamKind: "assistant_text", delta: "HANDOFF_OK" } }],
        { threadId: "thread", turnId: "turn", marker: "HANDOFF_OK" },
      ),
    ).toBe(true);
  });

  it("requires the post-dispatch session model to match the archived selection", () => {
    expect(matchesArchivedModel("gpt-5.3-codex", "gpt-5.3-codex")).toBe(true);
    expect(matchesArchivedModel("gpt-5.3-codex", "gpt-5.3-codex-spark")).toBe(false);
    expect(matchesArchivedModel(undefined, "gpt-5.3-codex")).toBe(false);
  });
});
