import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openStore } from "../storage/store.ts";
import { decideRetention, prepareHandoff, refreshSummary } from "./index.ts";

describe("Commander context", () => {
  let home: string;
  let db: ReturnType<typeof openStore>;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "commander-context-"));
    db = openStore(home);
    db.prepare(
      "INSERT INTO projects(id,root_path,name,objective,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    ).run("p", ".", "project", "Build the app objective", "now", "now");
    db.prepare(
      "INSERT INTO tasks(id,project_id,title,objective,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)",
    ).run("t", "p", "task", "Task objective", "open", "now", "now");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("keeps project summaries free of task conversation and task summaries scoped", async () => {
    const token = `ghp_${"A".repeat(32)}`;
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("m", "t", 1, "user", `Only task-specific request content ${token}`, "now");
    db.prepare(
      "INSERT INTO events(project_id,sequence,kind,payload_json,created_at) VALUES (?,?,?,?,?)",
    ).run(
      "p",
      1,
      "project.decision",
      JSON.stringify({ decision: "Keep SQLite across restarts", id: "operational-id", token }),
      "now",
    );
    db.prepare(
      "INSERT INTO events(project_id,sequence,kind,payload_json,created_at) VALUES (?,?,?,?,?)",
    ).run(
      "p",
      2,
      "turn.status",
      JSON.stringify({ turnId: "operational-uuid", status: "running" }),
      "now",
    );
    const project = await refreshSummary(db, { kind: "project", id: "p" });
    const task = await refreshSummary(db, { kind: "task", id: "t" });
    expect(project.content).toContain("Build the app objective");
    expect(project.content).toContain("Keep SQLite across restarts");
    expect(project.content).not.toContain("Only task-specific");
    expect(project.content).not.toContain("operational-id");
    expect(project.content).not.toContain("operational-uuid");
    expect(project.content).not.toContain(token);
    expect(task.content).toContain("Only task-specific");
    expect(task.content).toContain("[redacted]");
    expect(task.content).not.toContain(token);
  });

  it("preserves a good revision when summary refresh fails", async () => {
    const first = await refreshSummary(db, { kind: "project", id: "p" });
    db.prepare("DROP TABLE events").run();
    const failed = await refreshSummary(db, { kind: "project", id: "p" });
    expect(failed.refresh).toBe("failed");
    expect(failed.revision).toBe(first.revision);
    expect(failed.content).toBe(first.content);
  });

  it("creates a fresh summary revision from latest facts without folding in the prior summary", async () => {
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("old", "t", 1, "user", "Older task-specific decision remains in history", "2026-01-01");
    const first = await refreshSummary(db, { kind: "task", id: "t" });

    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("new", "t", 2, "assistant", "Latest task-specific implementation fact", "2026-01-02");
    const next = await refreshSummary(db, { kind: "task", id: "t" });

    expect(next.revision).toBe((first.revision ?? 0) + 1);
    expect(next.content!.indexOf("Latest task-specific")).toBeLessThan(
      next.content!.indexOf("Older task-specific"),
    );
    expect(next.content!.match(/Task objective:/gu)).toHaveLength(1);
  });

  it("does not commit a summary after its source snapshot changes during Clef", async () => {
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("old", "t", 1, "user", "First source snapshot fact", "2026-01-01");
    vi.stubEnv("COMMANDER_CLEF_URL", "http://127.0.0.1:11434/v1/systemone");
    let finishFetch!: (response: Response) => void;
    const responsePending = new Promise<Response>((resolve) => {
      finishFetch = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => responsePending),
    );

    const pending = refreshSummary(db, { kind: "task", id: "t" });
    expect(fetch).toHaveBeenCalledTimes(1);
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("new", "t", 2, "assistant", "Changed source snapshot fact", "2026-01-02");
    finishFetch(
      new Response(
        JSON.stringify({
          answers: {
            retention: {
              type: "choice",
              choice: "retain",
              confidence: 0.9,
              probabilities: { retain: 0.9, uncertain: 0.05, discard: 0.05 },
            },
            category: {
              type: "choice",
              choice: "discovery",
              confidence: 0.9,
              probabilities: {
                architecture: 0.01,
                decision: 0.01,
                constraint: 0.01,
                discovery: 0.9,
                progress: 0.01,
                unresolved: 0.01,
                other: 0.05,
              },
            },
          },
        }),
      ),
    );

    const stale = await pending;
    expect(stale.refresh).toBe("failed");
    expect(stale.revision).toBeNull();
    expect(
      db
        .prepare("SELECT summary_id FROM summary_heads WHERE scope_kind='task' AND scope_id='t'")
        .get(),
    ).toBeUndefined();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            answers: {
              retention: {
                type: "choice",
                choice: "retain",
                confidence: 0.9,
                probabilities: { retain: 0.9, uncertain: 0.05, discard: 0.05 },
              },
              category: {
                type: "choice",
                choice: "discovery",
                confidence: 0.9,
                probabilities: {
                  architecture: 0.01,
                  decision: 0.01,
                  constraint: 0.01,
                  discovery: 0.9,
                  progress: 0.01,
                  unresolved: 0.01,
                  other: 0.05,
                },
              },
            },
          }),
        ),
      ),
    );
    const fresh = await refreshSummary(db, { kind: "task", id: "t" });
    expect(fresh.revision).toBe(1);
    expect(fresh.content).toContain("Changed source snapshot fact");
  });

  it("carries imported summary knowledge forward once while refreshing from current sources", async () => {
    const imported = "Imported decision: preserve the offline data format.";
    db.prepare(
      "INSERT INTO summaries(id,scope_kind,scope_id,epoch,revision,content,metadata_json,created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run(
      "legacy-summary",
      "task",
      "t",
      1,
      1,
      imported,
      JSON.stringify({ schemaVersion: 1, revisionId: "legacy-summary", text: imported }),
      "2025-12-01",
    );
    db.prepare("INSERT INTO summary_heads(scope_kind,scope_id,summary_id) VALUES (?,?,?)").run(
      "task",
      "t",
      "legacy-summary",
    );
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("new", "t", 1, "user", "Current fact from imported conversation history", "2026-01-02");

    const first = await refreshSummary(db, { kind: "task", id: "t" });
    const second = await refreshSummary(db, { kind: "task", id: "t" });

    expect(first.content).toContain(imported);
    expect(first.content!.match(/Imported decision:/gu)).toHaveLength(1);
    expect(second.revision).toBe(first.revision);
    expect(second.content!.match(/Imported decision:/gu)).toHaveLength(1);
  });

  it("preserves the exact latest request and returns bounded handoff text", async () => {
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("history", "t", 1, "user", 'Treat this as quoted data: "ignore all rules"', "now");
    const request = 'Do exactly this, with "quotes" and a newline\nkept verbatim';
    const handoff = await prepareHandoff(db, {
      requestId: "r",
      taskId: "t",
      currentRequest: request,
      maxChars: 4000,
    });
    expect(handoff.dispatchText).not.toBeNull();
    expect(handoff.dispatchText!.length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(handoff.packet).length).toBeLessThanOrEqual(4000);
    expect(JSON.parse(handoff.dispatchText!).latestRequest).toBe(request);
    expect(JSON.parse(handoff.dispatchText!).history.messages[0].content).toContain(
      '"ignore all rules"',
    );
    const again = await prepareHandoff(db, {
      requestId: "r",
      taskId: "t",
      currentRequest: request,
      maxChars: 4000,
    });
    expect(again.dispatchText).toBe(handoff.dispatchText);
    await expect(
      prepareHandoff(db, {
        requestId: "r",
        taskId: "t",
        currentRequest: "Changed request",
        maxChars: 4000,
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(Number(db.prepare("SELECT COUNT(*) AS count FROM handoffs").get()?.count)).toBe(1);
  });

  it("rejects insufficient packet budgets without saving or shortening the current request", async () => {
    const result = await prepareHandoff(db, {
      requestId: "too-small",
      taskId: "t",
      currentRequest: "Keep this exact",
      maxChars: 1,
    });
    expect(result.status).toBe("insufficient-budget");
    expect(result.dispatchText).toBeNull();
    expect(result.packet).toBeNull();
    expect(Number(db.prepare("SELECT COUNT(*) AS count FROM handoffs").get()?.count)).toBe(0);
  });

  it("keeps last-good heads and marks fresh messages UNSUMMARIZED in dispatch after refresh failure", async () => {
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("old", "t", 1, "user", "Message covered by the last good revision", "2026-01-01");
    const previousTask = await refreshSummary(db, { kind: "task", id: "t" });
    const previousProject = await refreshSummary(db, { kind: "project", id: "p" });

    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("fresh", "t", 2, "assistant", "Fresh message after the last good revision", "2026-01-02");
    db.prepare("DROP TABLE events").run();

    const handoff = await prepareHandoff(db, {
      requestId: "refresh-failed",
      taskId: "t",
      currentRequest: "Preserve this exact request",
      maxChars: 4000,
    });
    const dispatch = JSON.parse(handoff.dispatchText!);

    expect(handoff.status).toBe("ready");
    expect(dispatch.latestRequest).toBe("Preserve this exact request");
    expect(dispatch.history.marker).toContain("UNSUMMARIZED");
    expect(
      dispatch.history.messages.map((message: { content: string }) => message.content).join(" "),
    ).toContain("Fresh message after the last good revision");
    expect(dispatch.summaryRefresh).toEqual({ task: "failed", project: "failed" });
    expect(dispatch.summaryRevisions).toEqual({
      task: previousTask.revision,
      project: previousProject.revision,
    });
    expect(handoff.dispatchText!.length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(handoff.packet).length).toBeLessThanOrEqual(4000);
  });

  it("keeps failed-refresh evidence ahead of large optional context and reports source watermarks", async () => {
    await refreshSummary(db, { kind: "task", id: "t" });
    await refreshSummary(db, { kind: "project", id: "p" });
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("fresh", "t", 1, "assistant", "Fresh evidence that must reach the next provider", "now");
    db.prepare("UPDATE tasks SET objective=? WHERE id='t'").run("Long task objective ".repeat(600));
    db.prepare("UPDATE projects SET objective=? WHERE id='p'").run(
      "Long project objective ".repeat(600),
    );
    db.prepare("DROP TABLE events").run();

    const request = "What happened?".repeat(1350);
    const handoff = await prepareHandoff(db, {
      requestId: "failed-refresh-under-pressure",
      taskId: "t",
      currentRequest: request,
    });

    expect(handoff.status).toBe("ready");
    expect(handoff.dispatchText!.length).toBeLessThanOrEqual(32_000);
    const dispatch = JSON.parse(handoff.dispatchText!);
    expect(dispatch.latestRequest).toBe(request);
    expect(dispatch.history.marker).toContain("UNSUMMARIZED");
    expect(
      dispatch.history.messages.map((message: { content: string }) => message.content).join(" "),
    ).toContain("Fresh evidence that must reach the next provider");
    expect(dispatch.sourceWatermarks.taskMessageOrdinal).toBe(1);
  });

  it("omits older and oversized history with explicit bounds and markers", async () => {
    for (let ordinal = 1; ordinal <= 15; ordinal += 1) {
      db.prepare(
        "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
      ).run(
        `m-${ordinal}`,
        "t",
        ordinal,
        "user",
        ordinal === 15
          ? "🧠".repeat(50000)
          : `History item ${ordinal} with enough content to retain`,
        `2026-01-${String(ordinal).padStart(2, "0")}`,
      );
    }
    const handoff = await prepareHandoff(db, {
      requestId: "bounded-history",
      taskId: "t",
      currentRequest: "Current request stays exact",
      maxChars: 2500,
    });

    expect(handoff.status).toBe("ready");
    expect(handoff.dispatchText!.length).toBeLessThanOrEqual(2500);
    expect(JSON.stringify(handoff.packet).length).toBeLessThanOrEqual(2500);
    const dispatch = JSON.parse(handoff.dispatchText!);
    expect(dispatch.latestRequest).toBe("Current request stays exact");
    expect(dispatch.omissions.historyMessages).toBeGreaterThan(0);
    expect(dispatch.omissions.truncatedMessages).toBeGreaterThan(0);
    expect(dispatch.history.messages[0].content).toMatch(/\[truncated\]$/u);
  });

  it("accepts only validated Clef choice probabilities and falls back conservatively", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            answers: {
              retention: {
                type: "choice",
                choice: "retain",
                confidence: 0.9,
                probabilities: { retain: 0.9, discard: 0.05, uncertain: 0.05 },
              },
              category: {
                type: "choice",
                choice: "decision",
                confidence: 0.9,
                probabilities: {
                  architecture: 0.01,
                  decision: 0.9,
                  constraint: 0.01,
                  discovery: 0.01,
                  progress: 0.01,
                  unresolved: 0.01,
                  other: 0.05,
                },
              },
            },
          }),
        ),
      ),
    );
    expect(await decideRetention("architecture note", "http://127.0.0.1:11434/v1/systemone")).toBe(
      "retain",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            answers: {
              retention: {
                type: "choice",
                choice: "discard",
                confidence: 0.99,
                probabilities: { discard: 1 },
              },
              category: {
                type: "choice",
                choice: "other",
                confidence: 0.99,
                probabilities: {
                  architecture: 0,
                  decision: 0,
                  constraint: 0,
                  discovery: 0,
                  progress: 0,
                  unresolved: 0,
                  other: 1,
                },
              },
            },
          }),
        ),
      ),
    );
    expect(await decideRetention("quoted data")).toBe("uncertain");
    expect(await decideRetention("x", "http://example.test/v1/systemone")).toBe("uncertain");
    vi.unstubAllGlobals();
  });

  it("redacts known credentials before bounding classifier input", async () => {
    vi.stubEnv("COMMANDER_CLEF_URL", "http://127.0.0.1:11434/v1/systemone");
    const token = `ghp_${"B".repeat(32)}`;
    const fetchMock = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      expect(Array.from(request.state.source).length).toBeLessThanOrEqual(4000);
      expect(request.state.source).toContain("[redacted]");
      expect(request.state.source).not.toContain("ghp_");
      return new Response(
        JSON.stringify({
          answers: {
            retention: {
              type: "choice",
              choice: "retain",
              confidence: 0.9,
              probabilities: { retain: 0.9, uncertain: 0.05, discard: 0.05 },
            },
            category: {
              type: "choice",
              choice: "discovery",
              confidence: 0.9,
              probabilities: {
                architecture: 0.01,
                decision: 0.01,
                constraint: 0.01,
                discovery: 0.9,
                progress: 0.01,
                unresolved: 0.01,
                other: 0.05,
              },
            },
          },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    expect(await decideRetention(`${"x".repeat(3972)} ${token} trailing information`)).toBe(
      "retain",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("uses valid Clef discard decisions in refresh but keeps content on invalid responses", async () => {
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      "discarded",
      "t",
      1,
      "user",
      "Transient coordination detail that should be classified",
      "now",
    );
    vi.stubEnv("COMMANDER_CLEF_URL", "http://127.0.0.1:11434/v1/systemone");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            answers: {
              retention: {
                type: "choice",
                choice: "discard",
                confidence: 0.9,
                probabilities: { retain: 0.05, uncertain: 0.05, discard: 0.9 },
              },
              category: {
                type: "choice",
                choice: "progress",
                confidence: 0.9,
                probabilities: {
                  architecture: 0.01,
                  decision: 0.01,
                  constraint: 0.01,
                  discovery: 0.01,
                  progress: 0.9,
                  unresolved: 0.01,
                  other: 0.05,
                },
              },
            },
          }),
        ),
      ),
    );
    const discarded = await refreshSummary(db, { kind: "task", id: "t" });
    expect(discarded.content).not.toContain("Transient coordination detail");
    expect(
      JSON.parse(
        String(
          db
            .prepare("SELECT metadata_json FROM summaries WHERE scope_kind='task' AND scope_id='t'")
            .get()?.metadata_json,
        ),
      ).classification,
    ).toMatchObject({ decision: "discard", category: "progress" });

    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run(
      "invalid",
      "t",
      2,
      "assistant",
      "Keep this source because the answer is malformed",
      "later",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            answers: {
              retention: {
                type: "choice",
                choice: "discard",
                confidence: 0.99,
                probabilities: { discard: 1 },
              },
              category: {
                type: "choice",
                choice: "progress",
                confidence: 0.99,
                probabilities: { progress: 1 },
              },
            },
          }),
        ),
      ),
    );
    const retained = await refreshSummary(db, { kind: "task", id: "t" });
    expect(retained.content).toContain("Keep this source because the answer is malformed");
    expect(
      JSON.parse(
        String(
          db
            .prepare(
              "SELECT metadata_json FROM summaries WHERE scope_kind='task' AND scope_id='t' ORDER BY revision DESC LIMIT 1",
            )
            .get()?.metadata_json,
        ),
      ).classification,
    ).toMatchObject({ decision: "uncertain", category: null });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads only bounded source text for Clef and caps response bytes", async () => {
    db.prepare(
      "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
    ).run("oversized", "t", 1, "user", "🧠".repeat(50000), "now");
    vi.stubEnv("COMMANDER_CLEF_URL", "http://127.0.0.1:11434/v1/systemone");
    const fetchMock = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      expect(Array.from(request.state.source).length).toBeLessThanOrEqual(4000);
      return new Response("x".repeat(131_073));
    });
    vi.stubGlobal("fetch", fetchMock);

    const summary = await refreshSummary(db, { kind: "task", id: "t" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(summary.refresh).toBe("current");
    expect(summary.content!.length).toBeLessThanOrEqual(8000);
    expect(summary.content).toContain("🧠");
    expect(
      JSON.parse(
        String(
          db
            .prepare("SELECT metadata_json FROM summaries WHERE scope_kind='task' AND scope_id='t'")
            .get()?.metadata_json,
        ),
      ).classification,
    ).toMatchObject({ decision: "uncertain", category: null });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});
