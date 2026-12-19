import { describe, expect, it } from "vitest";
import {
  desktopCommandTypes,
  parseDesktopDispatchRequest,
  parseDesktopWorkerReply,
  parseDesktopWorkerRequest,
} from "./desktop.ts";

const requestId = "1a2b3c4d-1234-4234-8234-123456789abc";

describe("Commander desktop protocol", () => {
  it("accepts only the desktop command surface", () => {
    expect(desktopCommandTypes).not.toContain("help");
    expect(parseDesktopDispatchRequest({ requestId, command: { type: "projects.list" } })).toEqual({
      requestId,
      command: { type: "projects.list" },
    });
    expect(() => parseDesktopDispatchRequest({ requestId, command: { type: "help" } })).toThrow();
  });

  it("parses dispatch, cancel, and shutdown messages at the worker boundary", () => {
    expect(
      parseDesktopWorkerRequest({
        type: "dispatch",
        requestId,
        command: { type: "providers.list" },
      }),
    ).toEqual({ type: "dispatch", requestId, command: { type: "providers.list" } });
    expect(parseDesktopWorkerRequest({ type: "cancel", requestId })).toEqual({
      type: "cancel",
      requestId,
    });
    expect(parseDesktopWorkerRequest({ type: "close" })).toEqual({ type: "close" });
    expect(() =>
      parseDesktopWorkerRequest({
        type: "dispatch",
        requestId,
        stream: true,
        command: { type: "projects.list" },
      }),
    ).toThrow();
  });

  it("accepts contract events only when their request ID matches", () => {
    const event = {
      type: "turn.activity",
      requestId,
      eventSeq: 1,
      at: "2026-12-16T00:00:00.000Z",
      projectId: "project-1",
      taskId: "task-1",
      turnId: "turn-1",
      activity: "command",
      state: "started",
    };
    expect(parseDesktopWorkerReply({ type: "event", requestId, event })).toEqual({
      type: "event",
      requestId,
      event,
    });
    expect(() =>
      parseDesktopWorkerReply({
        type: "event",
        requestId,
        event: { ...event, requestId: "1a2b3c4d-1234-4234-8234-123456789abd" },
      }),
    ).toThrow();
    expect(() =>
      parseDesktopWorkerReply({
        type: "event",
        requestId,
        event: { ...event, type: "summary.refresh" },
      }),
    ).toThrow();
  });
});
