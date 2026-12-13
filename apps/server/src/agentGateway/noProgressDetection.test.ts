import { describe, expect, it } from "vitest";
import { hasThreeTurnNoProgress, isWaitOrMaintenanceActivity } from "./noProgressDetection.ts";

const report = (turnId: string, evidence = "blocked by the locked dependency") => ({
  revisionId: "revision-a",
  turnId,
  evidence,
  noProgress: true,
  qualifying: true,
});

describe("goal no-progress detection", () => {
  it("requires three distinct qualifying turns", () => {
    expect(hasThreeTurnNoProgress([report("turn-1"), report("turn-2")], report("turn-3"))).toBe(
      true,
    );
    expect(hasThreeTurnNoProgress([report("turn-1")], report("turn-2"))).toBe(false);
  });

  it("deduplicates reports from one turn and resets on a new revision or blocker", () => {
    expect(
      hasThreeTurnNoProgress(
        [report("turn-1"), report("turn-1"), report("turn-2", "a different blocker")],
        report("turn-3"),
      ),
    ).toBe(false);
    expect(
      hasThreeTurnNoProgress(
        [report("turn-1"), report("turn-2"), { ...report("turn-3"), noProgress: false }],
        report("turn-3"),
      ),
    ).toBe(true);
    expect(
      hasThreeTurnNoProgress(
        [report("turn-1"), report("turn-2")],
        { ...report("turn-3"), revisionId: "revision-b" },
      ),
    ).toBe(false);
  });

  it("does not count approval, human-input, or maintenance-only activities", () => {
    expect(isWaitOrMaintenanceActivity("approval.requested")).toBe(true);
    expect(isWaitOrMaintenanceActivity("user-input.requested")).toBe(true);
    expect(isWaitOrMaintenanceActivity("context-window.updated")).toBe(true);
    expect(isWaitOrMaintenanceActivity("command.completed")).toBe(false);
  });

  it("never infers a blocker from ordinary progress evidence", () => {
    expect(
      hasThreeTurnNoProgress(
        [report("turn-1"), report("turn-2")].map((item) => ({ ...item, noProgress: false })),
        { ...report("turn-3"), noProgress: false },
      ),
    ).toBe(false);
  });
});
