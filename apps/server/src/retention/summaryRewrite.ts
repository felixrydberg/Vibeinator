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

  if (!Array.isArray(record.citedCandidateIds) || !Array.isArray(record.processedCandidateIds))
    return null;
  const allowedCandidates = new Map<string, SummaryRewriteCandidate>(
    input.candidates.map((candidate) => [candidate.candidateId, candidate]),
  );
  const normalizeIds = (ids: unknown[]) =>
    [...new Set(ids)]
      .filter((id): id is string => typeof id === "string" && allowedCandidates.has(id))
      .map((id) => allowedCandidates.get(id)!.candidateId);
  const citedCandidateIds = normalizeIds(record.citedCandidateIds);
  const processedCandidateIds = normalizeIds(record.processedCandidateIds);
  if (
    citedCandidateIds.length !== record.citedCandidateIds.length ||
    processedCandidateIds.length !== record.processedCandidateIds.length ||
    processedCandidateIds.length !== input.candidates.length ||
    !input.candidates.every((candidate) => processedCandidateIds.includes(candidate.candidateId))
  )
    return null;
  // An empty first summary is a valid explicit acknowledgement only when the
  // provider processed every section and cited none. Do not invent evidence
  // or make the maintenance loop retry an all-redundant batch.
  if (
    text.length > SUMMARY_REWRITE_MAX_CHARS ||
    (text.length === 0 && citedCandidateIds.length !== 0)
  )
    return null;
  const allowed = new Map<string, InformationSource>();
  for (const source of citedCandidateIds.flatMap((id) => allowedCandidates.get(id)!.sources)) {
    allowed.set(JSON.stringify(source), source);
  }
  const unique = new Map<string, InformationSource>();
  for (const source of [...(input.current?.sources ?? []), ...allowed.values()].slice(-1000)) {
    unique.set(JSON.stringify(source), source);
  }
  return {
    text: text.length === 0 ? (input.current?.text ?? "") : text,
    sources: [...unique.values()],
    candidateIds: processedCandidateIds,
    citedCandidateIds,
  };
}
