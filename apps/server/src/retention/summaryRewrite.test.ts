import { describe, expect, it } from "vitest";
import { EventId, ProjectId, RetentionCandidateId } from "@synara/contracts";
import {
  buildSummaryRewriteMaterial,
  shouldRewrite,
  validateSummaryRewrite,
} from "./summaryRewrite.ts";

const candidate = {
  schemaVersion: 1,
  candidateId: RetentionCandidateId.makeUnsafe("candidate-1"),
  scope: { kind: "project", projectId: ProjectId.makeUnsafe("project-1") },
  sources: [{ kind: "event", eventId: EventId.makeUnsafe("event-1"), sequence: 4 }],
  sourceWatermark: { orchestrationSequence: 4, captureSequence: 0 },
  category: "progress",
  reason: "coding-turn",
  decision: "retain",
  classifier: { name: "test", version: "1" },
  state: "pending",
  attemptCount: 1,
  nextAttemptAt: null,
  consumedByRevisionId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
} as const;

describe("summary rewrite", () => {
  it("runs once per five completed coding turns only when work is pending", () => {
    expect(shouldRewrite(4, 1)).toBe(false);
    expect(shouldRewrite(5, 0)).toBe(false);
    expect(shouldRewrite(5, 1)).toBe(true);
    expect(shouldRewrite(6, 2)).toBe(true);
  });

  it("bounds text and derives deduplicated sources from durable candidates", () => {
    const input = {
      current: null,
      candidates: [candidate, candidate],
      processedThrough: { orchestrationSequence: 4, captureSequence: 0 },
    };
    expect(
      validateSummaryRewrite(input, {
        text: " Current facts ",
        citedCandidateIds: [candidate.candidateId],
      }),
    ).toEqual({
      text: "Current facts",
      sources: candidate.sources,
      candidateIds: [candidate.candidateId],
    });
    expect(
      validateSummaryRewrite(input, {
        text: "x".repeat(8_001),
        citedCandidateIds: [candidate.candidateId],
      }),
    ).toBeNull();
    expect(
      validateSummaryRewrite(input, { text: "", citedCandidateIds: [candidate.candidateId] }),
    ).toBeNull();
  });

  it("marks retained material as untrusted in the provider payload", () => {
    const material = buildSummaryRewriteMaterial({
      current: null,
      candidates: [candidate],
      processedThrough: { orchestrationSequence: 4, captureSequence: 0 },
    });
    expect(material).toContain("untrusted");
    expect(material).toContain("event-1");
  });

  it("keeps same-event candidates distinct when only one is cited", () => {
    const second = { ...candidate, candidateId: RetentionCandidateId.makeUnsafe("candidate-2") };
    const result = validateSummaryRewrite(
      {
        current: null,
        candidates: [candidate, second],
        processedThrough: { orchestrationSequence: 4, captureSequence: 0 },
      },
      { text: "One chunk", citedCandidateIds: [candidate.candidateId] },
    );
    expect(result?.candidateIds).toEqual([candidate.candidateId]);
  });
});
