export interface QualificationEventLike {
  readonly threadId?: unknown;
  readonly turnId?: unknown;
  readonly type?: unknown;
  readonly payload?: unknown;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Synthetic terminal events are manager bookkeeping, not provider interruption evidence. */
export function isSyntheticCodexInterruption(payload: unknown): boolean {
  const record = asRecord(payload);
  return record?.reason === "provider-already-idle" || record?.abandonedBy === "turnIdleWatchdog";
}

/** Only assistant text qualifies as a provider response; tool/reasoning streams do not. */
export function hasAssistantTextMarker(
  events: ReadonlyArray<QualificationEventLike>,
  input: { readonly threadId: unknown; readonly turnId: unknown; readonly marker: string },
): boolean {
  return events
    .filter(
      (event) =>
        event.threadId === input.threadId &&
        event.turnId === input.turnId &&
        event.type === "content.delta" &&
        asRecord(event.payload)?.streamKind === "assistant_text",
    )
    .map((event) => asRecord(event.payload)?.delta)
    .filter((delta): delta is string => typeof delta === "string")
    .join("")
    .includes(input.marker);
}

/** A handoff qualifies only when the running session kept the archived selection. */
export function matchesArchivedModel(sessionModel: unknown, archivedModel: unknown): boolean {
  return (
    typeof sessionModel === "string" &&
    typeof archivedModel === "string" &&
    sessionModel === archivedModel
  );
}
