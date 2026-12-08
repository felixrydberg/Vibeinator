import { describe, expect, it } from "vitest";
import { EventId, ProjectId, RetentionCandidateId, SummaryRevisionId } from "@synara/contracts";
import { validateSummaryRewrite } from "./summaryRewrite.ts";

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
  it("preserves evidence for facts carried forward from the prior summary", () => {
    const priorSource = {
      kind: "event" as const,
      eventId: EventId.makeUnsafe("prior-event"),
      sequence: 2,
    };
    const result = validateSummaryRewrite(
      {
        current: {
          schemaVersion: 1,
          revisionId: SummaryRevisionId.makeUnsafe("prior"),
          scope: candidate.scope,
          revision: 1,
          previousRevisionId: null,
          text: "Prior retained fact",
          sources: [priorSource],
          processedThrough: { orchestrationSequence: 2, captureSequence: 0 },
          generation: null,
          createdAt: candidate.createdAt,
        },
        candidates: [candidate],
        processedThrough: candidate.sourceWatermark,
      },
      { text: "Prior retained fact and new fact", citedCandidateIds: [candidate.candidateId] },
    );
    expect(result?.sources).toEqual([priorSource, ...candidate.sources]);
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
