import type {
  OrchestrationReadModel,
  OrchestrationThread,
  ProjectId,
  ThreadId,
} from "@synara/contracts";

import { threadHasInFlightTurn } from "./commandInvariants.ts";

function hasAdmissionInFlightTurn(thread: OrchestrationThread): boolean {
  // A failed provider start can leave a stale latest-turn projection after
  // returning its session to an error state. Likewise, a queued-only child
  // gets a starting placeholder before it has a projected turn. Neither owns
  // a provider slot yet; an independent starting child with a projected turn
  // still does.
  if (thread.session?.activeTurnId === null) {
    if (thread.session.status === "error") return false;
  }
  return threadHasInFlightTurn(thread);
}

function providerSessionOwner(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
): OrchestrationThread {
  let current = thread;
  const visited = new Set<ThreadId>();
  while (!visited.has(current.id)) {
    visited.add(current.id);
    // Synthetic subagent rows are delivery/projection identities, never
    // provider-session owners. A linked non-synthetic child with its own
    // session is an independent runtime and must retain that ownership.
    if (
      !current.id.startsWith("subagent:") &&
      current.session &&
      !(current.session.status === "starting" && current.latestTurn === null)
    )
      return current;
    const parent = current.parentThreadId
      ? readModel.threads.find(
          (candidate) =>
            candidate.id === current.parentThreadId &&
            (candidate.deletedAt === undefined || candidate.deletedAt === null),
        )
      : readModel.threads
          .filter(
            (candidate) =>
              (candidate.deletedAt === undefined || candidate.deletedAt === null) &&
              candidate.projectId === current.projectId &&
              current.id.startsWith(`subagent:${candidate.id}:`),
          )
          .toSorted((left, right) => right.id.length - left.id.length)[0];
    if (!parent) return current;
    current = parent;
  }
  return current;
}

/** Returns the other project thread currently holding the coding slot. */
export function activeProjectCodingTurn(input: {
  readonly readModel: OrchestrationReadModel;
  readonly projectId: ProjectId;
  readonly targetThreadId: ThreadId;
}): OrchestrationThread | undefined {
  const target = input.readModel.threads.find((thread) => thread.id === input.targetThreadId);
  const targetOwner = target ? providerSessionOwner(input.readModel, target) : undefined;
  return input.readModel.threads.find(
    (thread) =>
      thread.projectId === input.projectId &&
      hasAdmissionInFlightTurn(thread) &&
      providerSessionOwner(input.readModel, thread).id !== targetOwner?.id,
  );
}

export function projectCodingAdmissionDetail(
  projectId: ProjectId,
  holder: OrchestrationThread,
): string {
  return `Project '${projectId}' already has an active coding turn on thread '${holder.id}'. Interrupt or wait for that turn before starting another.`;
}

export function isProjectCodingAdmissionDetail(detail: string): boolean {
  return (
    detail.startsWith("Project '") &&
    detail.includes("' already has an active coding turn on thread '")
  );
}
