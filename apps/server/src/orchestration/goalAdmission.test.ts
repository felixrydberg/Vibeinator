import { describe, expect, it } from "vitest";
import { ProjectId, ThreadId, TurnId } from "@synara/contracts";

import {
  activeProjectCodingTurn,
  isProjectCodingAdmissionDetail,
  projectCodingAdmissionDetail,
} from "./goalAdmission.ts";

const projectId = ProjectId.makeUnsafe("project-1");
const threadId = ThreadId.makeUnsafe("thread-1");
const otherThreadId = ThreadId.makeUnsafe("thread-2");

function thread(
  id: ThreadId,
  input: {
    dispatchOrigin?: "user" | "agent" | "automation";
    running?: boolean;
    parentThreadId?: ThreadId | null;
    synthetic?: boolean;
  } = {},
) {
  const actualId = input.synthetic ? ThreadId.makeUnsafe(`subagent:${id}:task`) : id;
  return {
    id: actualId,
    projectId,
    parentThreadId: input.parentThreadId ?? null,
    latestTurn: input.running
      ? {
          state: "running",
          turnId: TurnId.makeUnsafe(`turn-${id}`),
          dispatchOrigin: input.dispatchOrigin ?? "user",
        }
      : null,
    session: input.running
      ? { status: "running", activeTurnId: TurnId.makeUnsafe(`turn-${id}`) }
      : null,
    messages: input.running ? [{ dispatchOrigin: input.dispatchOrigin ?? "user" }] : [],
  } as never;
}

describe("project coding admission", () => {
  it("finds one active coding turn and excludes the requesting thread", () => {
    const holder = thread(otherThreadId, { running: true });
    const readModel = { threads: [thread(threadId), holder] } as never;
    expect(activeProjectCodingTurn({ readModel, projectId, targetThreadId: threadId })?.id).toBe(
      otherThreadId,
    );
    expect(
      activeProjectCodingTurn({ readModel, projectId, targetThreadId: otherThreadId })?.id,
    ).toBeUndefined();
  });

  it("releases admission after interruption or failure", () => {
    const readModel = { threads: [thread(threadId), thread(otherThreadId)] } as never;
    expect(
      activeProjectCodingTurn({ readModel, projectId, targetThreadId: threadId }),
    ).toBeUndefined();
  });

  it("counts automation-origin coding turns as project slot holders", () => {
    const readModel = {
      threads: [
        thread(threadId),
        thread(otherThreadId, { running: true, dispatchOrigin: "automation" }),
      ],
    } as never;
    expect(activeProjectCodingTurn({ readModel, projectId, targetThreadId: threadId })?.id).toBe(
      otherThreadId,
    );
  });

  it("allows a child turn owned by the active parent session", () => {
    const parent = thread(threadId, { running: true });
    const child = Object.assign(thread(otherThreadId), { parentThreadId: threadId });
    const readModel = { threads: [parent, child] } as never;
    expect(
      activeProjectCodingTurn({ readModel, projectId, targetThreadId: otherThreadId }),
    ).toBeUndefined();
  });

  it("keeps independent linked sessions in their own admission slot", () => {
    const parent = thread(threadId, { running: true });
    const child = Object.assign(thread(otherThreadId, { running: true }), {
      parentThreadId: threadId,
    });
    const readModel = { threads: [parent, child] } as never;
    expect(
      activeProjectCodingTurn({ readModel, projectId, targetThreadId: otherThreadId })?.id,
    ).toBe(threadId);
  });

  it.each(["starting", "ready"] as const)(
    "does not let an independent linked %s child bypass an active parent",
    (status) => {
      const parent = thread(threadId, { running: true });
      const child = Object.assign(
        thread(otherThreadId, status === "starting" ? { running: true } : {}),
        {
          parentThreadId: threadId,
          session: { status, activeTurnId: null },
        },
      );
      const readModel = { threads: [parent, child] } as never;
      expect(
        activeProjectCodingTurn({ readModel, projectId, targetThreadId: otherThreadId })?.id,
      ).toBe(threadId);
    },
  );

  it("does not let the parent bypass a starting independent child", () => {
    const parent = thread(threadId);
    const child = Object.assign(thread(otherThreadId, { running: true }), {
      parentThreadId: threadId,
      session: { status: "starting", activeTurnId: null },
    });
    const readModel = { threads: [parent, child] } as never;
    expect(activeProjectCodingTurn({ readModel, projectId, targetThreadId: threadId })?.id).toBe(
      otherThreadId,
    );
  });

  it("keeps synthetic children owned by their parent even with a stale session row", () => {
    const parent = thread(threadId, { running: true });
    const child = Object.assign(thread(otherThreadId, { running: true, synthetic: true }), {
      parentThreadId: threadId,
    });
    const readModel = { threads: [parent, child] } as never;
    expect(
      activeProjectCodingTurn({
        readModel,
        projectId,
        targetThreadId: ThreadId.makeUnsafe("subagent:thread-2:task"),
      }),
    ).toBeUndefined();
  });

  it("explains the authoritative holder", () => {
    const detail = projectCodingAdmissionDetail(projectId, thread(otherThreadId));
    expect(detail).toContain("thread-2");
    expect(isProjectCodingAdmissionDetail(detail)).toBe(true);
    expect(isProjectCodingAdmissionDetail("not a project admission failure")).toBe(false);
  });
});
