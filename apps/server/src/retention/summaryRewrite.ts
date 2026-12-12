import type {
  DurableRetentionCandidate,
  DurableSummaryRevision,
  InformationSource,
  InformationWatermark,
} from "@synara/contracts";

export const SUMMARY_REWRITE_CADENCE_TURNS = 5;
export const SUMMARY_REWRITE_MAX_CHARS = 8_000;

export type SummaryRewriteCandidate = DurableRetentionCandidate & {
  /** Exact retained source text, read from immutable orchestration storage. */
  readonly sourceText?: string;
};

export interface SummaryRewriteInput {
  readonly current: DurableSummaryRevision | null;
  readonly candidates: ReadonlyArray<SummaryRewriteCandidate>;
  readonly processedThrough: InformationWatermark;
}

export interface SummaryRewriteOutput {
  readonly text: string;
  readonly sources: ReadonlyArray<InformationSource>;
  readonly candidateIds: ReadonlyArray<SummaryRewriteCandidate["candidateId"]>;
  readonly citedCandidateIds?: ReadonlyArray<SummaryRewriteCandidate["candidateId"]>;
}

/**
 * Validate provider output before it can reach the durable store. Sources are
 * taken from retained candidates, never from model-provided identifiers.
 */
export function validateSummaryRewrite(
  input: SummaryRewriteInput,
  output: unknown,
): SummaryRewriteOutput | null {
  if (typeof output !== "object" || output === null) return null;
  const record = output as {
    readonly text?: unknown;
    readonly citedCandidateIds?: unknown;
    readonly processedCandidateIds?: unknown;
    readonly sources?: unknown;
  };
  if (typeof record.text !== "string") return null;
  const text = record.text.trim();
  if (text.length === 0 || text.length > SUMMARY_REWRITE_MAX_CHARS) return null;

  if (!Array.isArray(record.processedCandidateIds)) return null;
  const allowedCandidates = new Map<string, SummaryRewriteCandidate>(
    input.candidates.map((candidate) => [candidate.candidateId, candidate]),
  );
  const normalizeIds = (ids: unknown[]) =>
    [...new Set(ids)]
      .filter((id): id is string => typeof id === "string" && allowedCandidates.has(id))
      .map((id) => allowedCandidates.get(id)!.candidateId);
  const citedCandidateIds = Array.isArray(record.citedCandidateIds)
    ? normalizeIds(record.citedCandidateIds)
    : undefined;
  const processedCandidateIds = normalizeIds(record.processedCandidateIds);
  if (
    (citedCandidateIds !== undefined &&
      citedCandidateIds.length !== record.citedCandidateIds.length) ||
    processedCandidateIds.length !== record.processedCandidateIds.length ||
    processedCandidateIds.length !== input.candidates.length ||
    !input.candidates.every((candidate) => processedCandidateIds.includes(candidate.candidateId))
  )
    return null;
  const allowed = new Map<string, InformationSource>();
  for (const source of (
    citedCandidateIds ?? input.candidates.map((candidate) => candidate.candidateId)
  ).flatMap((id) => allowedCandidates.get(id)!.sources)) {
    allowed.set(JSON.stringify(source), source);
  }
  const unique = new Map<string, InformationSource>();
  for (const source of [...(input.current?.sources ?? []), ...allowed.values()].slice(-1000)) {
    unique.set(JSON.stringify(source), source);
  }
  return {
    text,
    sources: [...unique.values()],
    candidateIds: processedCandidateIds,
    citedCandidateIds,
  };
}
