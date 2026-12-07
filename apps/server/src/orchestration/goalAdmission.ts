import type {
  OrchestrationReadModel,
  OrchestrationThread,
  ProjectId,
  ThreadId,
} from "@synara/contracts";

import { threadHasInFlightTurn } from "./commandInvariants.ts";

/**
 * Returns the other project thread currently holding the coding slot.
 * Automation/maintenance turns are intentionally excluded: they cannot claim
 * coding progress or prevent a user/agent coding turn from being admitted.
 */
export function activeProjectCodingTurn(input: {
  readonly readModel: OrchestrationReadModel;
  readonly projectId: ProjectId;
  readonly excludeThreadId: ThreadId;
}): OrchestrationThread | undefined {
  return input.readModel.threads.find(
    (thread) =>
      thread.id !== input.excludeThreadId &&
      thread.projectId === input.projectId &&
      thread.parentThreadId === null &&
      thread.messages?.at(-1)?.dispatchOrigin !== "automation" &&
      threadHasInFlightTurn(thread),
  );
}

export function projectCodingAdmissionDetail(
  projectId: ProjectId,
  holder: OrchestrationThread,
): string {
  return `Project '${projectId}' already has an active coding turn on thread '${holder.id}'. Interrupt or wait for that turn before starting another.`;
}
