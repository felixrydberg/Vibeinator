import { describe, it, expect } from "vitest";
import {
  parseServerMetadata,
  parseServerLockRecord,
  parseServerTokenRecord,
  parseServerReply,
  parseServerRequest,
  parseServerStatus,
} from "./server.ts";

const homeId = "b".repeat(32);
const token = "a".repeat(64);
const at = "2026-01-05T00:00:00Z";
const lock = {
  protocolVersion: 1,
  instanceId: "instance",
  homeId,
  pid: 1,
  startedAt: at,
  lifecycle: "daemon",
  transport: { kind: "unix-socket", path: "/tmp/commander.sock" },
};
const metadata = { ...lock, binaryVersion: "test", homeDir: "/home/test" };
const status = {
  ...metadata,
  activeConnections: 1,
  activeSubscriptions: 0,
  activeRequests: 0,
  uptimeMs: 123,
};
const hello = { type: "hello", homeId, protocolVersion: 1, token, clientKind: "desktop" };
const requestId = "req";
const event = { type: "project.created", requestId, eventSeq: 1, projectId: "p", at };
const result = { ok: true, requestId, command: "projects.list", value: { projects: [] } };
describe("per-home server boundary", () => {
  it("keeps the token out of public state", () => {
    expect(parseServerLockRecord(lock)).toEqual(lock);
    expect(parseServerMetadata(metadata)).toEqual(metadata);
    expect(parseServerStatus(status)).toEqual(status);
    expect(
      parseServerTokenRecord({ token, instanceId: "i", protocolVersion: 1, createdAt: at }).token,
    ).toBe(token);
    expect(() => parseServerMetadata({ ...metadata, token })).toThrow();
    expect(() => parseServerStatus({ ...status, token })).toThrow();
    expect(() => parseServerLockRecord({ ...lock, startedAt: "2026-02-31" })).toThrow();
    expect(() =>
      parseServerMetadata({ ...metadata, transport: { kind: "tcp", path: "test" } }),
    ).toThrow();
  });
  it("accepts permission requests and events stored before they could be answered", () => {
    const approval = {
      id: "a",
      taskId: "t",
      turnId: "u",
      provider: "codex",
      kind: "command",
      target: "npm test",
      reason: null,
      outsideSandbox: true,
      canAllowThread: true,
      state: "pending",
      answer: null,
      decidedBy: null,
      requestedAt: at,
      answeredAt: null,
    };
    const old = {
      type: "turn.approval",
      requestId,
      eventSeq: 1,
      at,
      projectId: "p",
      taskId: "t",
      turnId: "u",
      state: "required",
      message: "Approval required",
      tool: null,
    };
    const accepts = (event: unknown) => parseServerReply({ type: "event", requestId, event });
    expect(() => accepts(old)).not.toThrow();
    expect(() => accepts({ ...old, approval })).not.toThrow();
    expect(() => accepts({ ...old, approval: { ...approval, state: "maybe" } })).toThrow();
    const value = { approvals: [approval] };
    expect(() =>
      parseServerReply({
        type: "result",
        requestId,
        result: { ok: true, requestId, command: "approvals.list", value },
      }),
    ).not.toThrow();
    const command = { type: "approvals.answer", approvalId: "a", answer: "allow-once" };
    expect(parseServerRequest({ type: "dispatch", requestId, command })).toMatchObject({ command });
    expect(() =>
      parseServerRequest({
        type: "dispatch",
        requestId,
        command: { ...command, answer: "allow-everything" },
      }),
    ).toThrow();
  });
  it("validates discovery, requests and control responses", () => {
    for (const frame of [
      hello,
      { type: "ping", requestId },
      { type: "status", requestId },
      { type: "cancel", requestId },
      { type: "dispatch", requestId, command: { type: "projects.list" } },
      { type: "subscribe", requestId, afterSequence: 0 },
      { type: "unsubscribe", requestId, subscriptionId: "s" },
      { type: "shutdown", requestId, ifIdle: true },
    ]) {
      expect(parseServerRequest(frame)).toEqual(frame);
      expect(() => parseServerRequest({ ...frame, extra: true })).toThrow();
    }
    for (const frame of [
      {
        type: "hello.ok",
        homeId,
        homeDir: "/home/test",
        instanceId: "i",
        lifecycle: "daemon",
        protocolVersion: 1,
        serverVersion: "1",
        maxFrameBytes: 1234,
        maxQueuedEvents: 512,
      },
      { type: "pong", requestId, at },
      { type: "status.ok", requestId, status },
      { type: "cancel.ok", requestId, accepted: false },
      { type: "event", subscriptionId: "s", event },
      { type: "result", requestId, result },
      { type: "events.dropped", requestId, droppedCount: 2, reason: "overflow" },
      { type: "subscribe.ok", requestId, subscriptionId: "s" },
      { type: "unsubscribe.ok", requestId, subscriptionId: "s", removed: true },
      { type: "shutdown.ok", requestId, accepted: true },
      { type: "error", code: "BAD_REQUEST", message: "error" },
    ]) {
      expect(parseServerReply(frame)).toEqual(frame);
      expect(() => parseServerReply({ ...frame, token })).toThrow();
    }
  });
  it("accepts a provider status with its last route", () => {
    const provider = {
      provider: "codex",
      executable: null,
      installed: true,
      version: null,
      authentication: "authenticated",
      models: [],
      capabilities: { start: true, resume: true, stop: true, usage: true, fullAccess: false },
      lastRoute: { model: null, reasoningEffort: "high" },
    };
    const frame = {
      type: "result",
      requestId,
      result: { ok: true, requestId, command: "providers.probe", value: { provider } },
    };
    expect(parseServerReply(frame)).toEqual(frame);
  });
  it("accepts messages with optional GitHub issue metadata", () => {
    const base = {
      id: "m1",
      taskId: "t1",
      turnId: "u1",
      ordinal: 1,
      role: "user",
      content: "Keep it small",
      createdAt: at,
    };
    const withIssue = {
      type: "result",
      requestId,
      result: {
        ok: true,
        requestId,
        command: "history.get",
        value: {
          messages: [{ ...base, issue: { repo: "example/demo", number: 42, title: "Fix" } }],
          nextAfterOrdinal: null,
        },
      },
    };
    expect(parseServerReply(withIssue)).toEqual(withIssue);
    expect(() =>
      parseServerReply({
        type: "result",
        requestId,
        result: {
          ok: true,
          requestId,
          command: "history.get",
          value: {
            messages: [{ ...base, issue: { repo: "example/demo", number: 0 } }],
            nextAfterOrdinal: null,
          },
        },
      }),
    ).toThrow();
  });
  it("rejects malformed or mismatched payloads", () => {
    for (const fields of [
      { protocolVersion: 2 },
      { homeId: "a" },
      { homeId: homeId.toUpperCase() },
      { token: "bad" },
      { maxQueuedEvents: 65537 },
      { clientPid: -1 },
    ]) {
      expect(() => parseServerRequest({ ...hello, ...fields })).toThrow();
    }
    for (const frame of [
      { type: "dispatch", requestId, command: { type: "turns.start" } },
      {
        type: "cancel",
        requestId: "req\n",
      },
      { type: "shutdown", requestId, ifIdle: "true" },
    ])
      expect(() => parseServerRequest(frame)).toThrow();
    for (const frame of [
      { type: "event", event },
      { type: "event", requestId: "other", event },
      { type: "event", requestId, event: { ...event, projectId: null } },
      { type: "events.dropped", droppedCount: 0, reason: "x" },
      { type: "result", requestId: "other", result },
      { type: "result", requestId, result: { ...result, value: { projects: [{}] } } },
    ]) {
      expect(() => parseServerReply(frame)).toThrow();
    }
  });
});
