import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { spawnProcessSync } from "../../../../packages/shared/src/processRuntime.ts";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LATEST_SCHEMA_VERSION, importLegacy, openStore, transaction } from "./store.ts";

const legacyFixture = readFileSync(new URL("./fixtures/legacy-v147.sql", import.meta.url), "utf8");

describe("Commander SQLite store", () => {
  let testHome: string;

  beforeEach(() => {
    testHome = mkdtempSync(join(tmpdir(), "commander-storage-test-"));
  });

  afterEach(() => {
    rmSync(testHome, { recursive: true, force: true });
  });

  const createLegacy = (filename = "legacy.sqlite") => {
    const sourcePath = join(testHome, filename);
    const source = new DatabaseSync(sourcePath);
    source.exec(legacyFixture);
    source.close();
    return sourcePath;
  };

  it("upgrades existing workflows without inferring an issue from the linked project", () => {
    const db = openStore(testHome);
    try {
      db.exec(`
        ALTER TABLE workflows DROP COLUMN github_issue_json;
        PRAGMA user_version = 12;
        INSERT INTO projects(id,root_path,name,github_repo,created_at,updated_at)
        VALUES ('p','/fixture','Existing','example/demo',1,1);
        INSERT INTO tasks(id,project_id,title,created_at,updated_at) VALUES ('t','p','#42',1,1);
        INSERT INTO workflows(id,active_task_id,kind,tier,pstack,use_worktrees,phase)
        VALUES ('w','t','feature',2,1,0,'compare');
      `);
    } finally {
      db.close();
    }
    const upgraded = openStore(testHome);
    try {
      expect(
        upgraded.prepare("SELECT phase,github_issue_json FROM workflows WHERE id='w'").get(),
      ).toMatchObject({
        phase: "compare",
        github_issue_json: null,
      });
    } finally {
      upgraded.close();
    }
  });

  it("keeps pstack disabled for projects created before schema 12", () => {
    const home = join(testHome, "commander-home");
    const db = openStore(home);
    try {
      db.exec(`
        ALTER TABLE projects DROP COLUMN pstack_enabled;
        PRAGMA user_version = 11;
        INSERT INTO projects(id,root_path,name,created_at,updated_at)
        VALUES ('existing','/fixture','Existing',1,1);
      `);
    } finally {
      db.close();
    }
    const upgraded = openStore(home);
    try {
      expect(upgraded.prepare("SELECT pstack_enabled FROM projects").get()).toMatchObject({
        pstack_enabled: 0,
      });
    } finally {
      upgraded.close();
    }
  });

  it("creates a versioned per-home store and refuses unknown databases", () => {
    const home = join(testHome, "commander-home");
    const db = openStore(home);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(LATEST_SCHEMA_VERSION);
    expect(db.prepare("PRAGMA application_id").get()?.application_id).toBe(0x434d4452);
    db.close();

    const unrelatedHome = join(testHome, "unrelated-home");
    mkdirSync(join(unrelatedHome, "userdata"), { recursive: true });
    const unrelated = new DatabaseSync(join(unrelatedHome, "userdata", "commander.sqlite"));
    unrelated.exec("CREATE TABLE unrelated(value TEXT)");
    unrelated.close();
    expect(() => openStore(unrelatedHome)).toThrow(/unrecognized SQLite database/);
    const untouched = new DatabaseSync(join(unrelatedHome, "userdata", "commander.sqlite"), {
      readOnly: true,
    });
    expect(untouched.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
    untouched.close();
  });

  it("rolls back failed operations and isolates nested failures with savepoints", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE values_seen(value INTEGER PRIMARY KEY)");

    expect(() =>
      transaction(db, () => {
        db.prepare("INSERT INTO values_seen(value) VALUES (?)").run(1);
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(db.prepare("SELECT value FROM values_seen").all()).toEqual([]);

    transaction(db, () => {
      db.prepare("INSERT INTO values_seen(value) VALUES (?)").run(1);
      try {
        transaction(db, () => {
          db.prepare("INSERT INTO values_seen(value) VALUES (?)").run(2);
          throw new Error("nested abort");
        });
      } catch {}
      db.prepare("INSERT INTO values_seen(value) VALUES (?)").run(3);
    });
    expect(db.prepare("SELECT value FROM values_seen ORDER BY value").all()).toEqual([
      { value: 1 },
      { value: 3 },
    ]);
    db.close();
  });

  it("upgrades v8 usage rows and reports the same partial chat count from both CLI formats", () => {
    const home = join(testHome, "commander-home");
    const db = openStore(home);
    try {
      importLegacy(db, createLegacy());
      db.exec("DROP INDEX usage_task_turn; PRAGMA user_version=8;");
    } finally {
      db.close();
    }
    const run = (...flags: string[]) => {
      const result = spawnProcessSync(
        process.execPath,
        [join(import.meta.dirname, "..", "bin.ts"), "task", "usage", "task-live", ...flags],
        {
          encoding: "utf8",
          env: { ...process.env, VIBEINATOR_HOME: home },
          timeout: 10000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    expect(run()).toContain("42 tokens · 1/2 turns");
    expect(JSON.parse(run("--json")).value.tokenUsage).toEqual({
      totalTokens: 42,
      reportedTurns: 1,
      turnCount: 2,
      input: { tokens: null, reportedTurns: 0 },
      output: { tokens: null, reportedTurns: 0 },
      cachedInput: { tokens: null, reportedTurns: 0 },
      outputRate: null,
    });
    const upgraded = openStore(home);
    try {
      expect(
        upgraded.prepare("SELECT name FROM sqlite_schema WHERE name='usage_task_turn'").get()?.name,
      ).toBe("usage_task_turn");
    } finally {
      upgraded.close();
    }
  }, 15000);

  it("imports complete text, summaries, native evidence, sessions and uncertain delivery inertly", () => {
    const sourcePath = createLegacy();
    const sourceBytes = readFileSync(sourcePath);
    const db = openStore(join(testHome, "commander-home"));
    try {
      const counts = importLegacy(db, sourcePath);
      expect(counts).toEqual({
        projects: 1,
        tasks: 1,
        turns: 2,
        messages: 2,
        events: 5,
        sessions: 3,
        summaries: 2,
        handoffs: 1,
        usage: 1,
      });
      expect(db.prepare("SELECT id,status,objective FROM tasks").all()).toEqual([
        { id: "task-live", status: "paused", objective: "Keep this objective intact" },
      ]);
      expect(
        db.prepare("SELECT content FROM messages WHERE source_id = ?").get("message-user")?.content,
      ).toBe("prefix 🦀 suffix remains searchable");
      expect(db.prepare("SELECT 1 FROM tasks WHERE id = ?").get("task-deleted")).toBeUndefined();
      expect(
        db.prepare("SELECT 1 FROM messages WHERE source_id = ?").get("message-deleted"),
      ).toBeUndefined();

      const turns = db
        .prepare(
          "SELECT id,provider,session_ref,delivery_state,outcome,dispatch_text,metadata_json FROM turns ORDER BY ordinal",
        )
        .all() as Array<{
        id: string;
        provider: string;
        session_ref: string | null;
        delivery_state: string;
        outcome: string | null;
        dispatch_text: string;
        metadata_json: string;
      }>;
      expect(turns[0]).toMatchObject({
        provider: "unknown",
        session_ref: null,
        delivery_state: "delivered",
        outcome: "completed",
        dispatch_text: "prefix 🦀 suffix remains searchable",
      });
      expect(JSON.parse(turns[0]!.metadata_json)).toMatchObject({
        imported: true,
        resumeAllowed: false,
      });
      expect(turns[1]).toMatchObject({
        provider: "unknown",
        session_ref: null,
        delivery_state: "uncertain",
        outcome: "uncertain",
        dispatch_text: "",
      });
      expect(JSON.parse(turns[1]!.metadata_json)).toMatchObject({
        imported: true,
        resumeAllowed: false,
        reconcileRequired: true,
        sourceEventId: "event-pending",
        sourceEventSequence: 2,
      });
      expect(db.prepare("SELECT resolution FROM reconciliation").all()).toEqual([]);

      expect(
        db
          .prepare("SELECT count(*) AS count FROM provider_sessions WHERE historical_only = 1")
          .get()?.count,
      ).toBe(3);
      expect(db.prepare("SELECT count(*) AS count FROM provider_configs").get()?.count).toBe(0);
      expect(db.prepare("SELECT count(*) AS count FROM summaries").get()?.count).toBe(2);
      expect(
        db
          .prepare("SELECT s.id,s.epoch FROM summary_heads h JOIN summaries s ON s.id=h.summary_id")
          .get(),
      ).toEqual({ id: "summary-project-epoch-2", epoch: 2 });
      expect(db.prepare("SELECT status,target_model FROM handoffs").get()).toEqual({
        status: "historical",
        target_model: "model-fixture",
      });
      expect(db.prepare("SELECT metric,value FROM usage").get()).toEqual({
        metric: "tokens",
        value: 42,
      });

      expect(
        db
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get("prefix AND suffix")?.count,
      ).toBeGreaterThan(0);
      expect(
        db
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get("native AND output")?.count,
      ).toBeGreaterThan(0);
      expect(
        db
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get("native AND fixture")?.count,
      ).toBeGreaterThan(0);
      expect(
        db
          .prepare(`SELECT count(*) AS count FROM history_fts
          JOIN history_search_documents ON history_search_documents.id = history_fts.rowid
          WHERE history_fts MATCH ? AND history_search_documents.project_id = ?`)
          .get("kickoff", "project-live")?.count,
      ).toBeGreaterThan(0);

      const nativePayload = db
        .prepare("SELECT payload_blob,payload_json FROM events WHERE source_id = ?")
        .get("capture-1") as { payload_blob: Uint8Array | null; payload_json: string };
      expect(nativePayload.payload_blob).toBeNull();
      expect(nativePayload.payload_json).toContain("native fixture 🦀");
      const runtimeEvent = db
        .prepare("SELECT payload_json FROM events WHERE source_id = ?")
        .get("runtime-event-1")?.payload_json as string;
      expect(runtimeEvent).toContain("native runtime output");
      expect(runtimeEvent).not.toContain("apiToken");
      expect(
        db
          .prepare(
            "SELECT count(*) AS count FROM provider_sessions WHERE metadata_json LIKE '%authToken%'",
          )
          .get()?.count,
      ).toBe(0);

      expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(readFileSync(sourcePath).equals(sourceBytes)).toBe(true);

      expect(importLegacy(db, sourcePath)).toEqual(counts);
      expect(db.prepare("SELECT count(*) AS count FROM messages").get()?.count).toBe(2);
    } finally {
      db.close();
    }
  });

  it("updates and removes history search results with the stored transcript", () => {
    const db = openStore(join(testHome, "commander-home"));
    try {
      db.prepare(
        "INSERT INTO projects(id,root_path,name,created_at,updated_at) VALUES (?,?,?,?,?)",
      ).run("project", "/synthetic", "Project", "now", "now");
      db.prepare(
        "INSERT INTO tasks(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)",
      ).run("task", "project", "Task", "now", "now");
      db.prepare(
        "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
      ).run("message", "task", 1, "user", "alpha blueberry", "now");
      const search = (term: string) =>
        db
          .prepare(
            "SELECT history_search_documents.record_id FROM history_fts JOIN history_search_documents ON history_search_documents.id=history_fts.rowid WHERE history_fts MATCH ?",
          )
          .all(term);
      expect(search("alpha")).toEqual([{ record_id: "message" }]);

      db.prepare("UPDATE messages SET content=? WHERE id=?").run("gamma blueberry", "message");
      expect(search("alpha")).toEqual([]);
      expect(search("gamma")).toEqual([{ record_id: "message" }]);

      db.prepare("DELETE FROM messages WHERE id=?").run("message");
      expect(search("gamma")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("removes nested and recognized credentials from imported metadata and native archives", () => {
    const sourcePath = createLegacy("legacy-credentials.sqlite");
    const genericCredential = "fixture-synthetic-credential";
    const providerCredential = "sk-ant-api03-uniquecredentialtail000000000";
    const archive = Buffer.from(
      JSON.stringify({
        data: {
          assistantText: "native ordinary text remains searchable",
          access_token: genericCredential,
          providerKey: providerCredential,
          usage: { inputTokens: 42, outputTokens: 9 },
        },
      }),
    );
    const archiveHash = createHash("sha256").update(archive).digest("hex");
    const legacy = new DatabaseSync(sourcePath);
    try {
      legacy
        .prepare("UPDATE durable_payloads SET byte_length=?,sha256=? WHERE payload_id=?")
        .run(archive.byteLength, archiveHash, "payload-1");
      legacy
        .prepare(
          "UPDATE durable_payload_chunks SET byte_length=?,sha256=?,bytes=? WHERE payload_id=?",
        )
        .run(archive.byteLength, archiveHash, archive, "payload-1");
      legacy.prepare("UPDATE native_captures SET metadata_json=? WHERE capture_id=?").run(
        JSON.stringify({
          detail: "ordinary metadata remains",
          nested: JSON.stringify({ apiToken: genericCredential, providerCredential }),
        }),
        "capture-1",
      );
      legacy.prepare("UPDATE provider_runtime_events SET event_json=? WHERE event_id=?").run(
        JSON.stringify({
          type: "assistant.delta",
          text: "ordinary historical chat text remains searchable",
          metadata: JSON.stringify({
            accessToken: genericCredential,
            nested: { secret: providerCredential },
            usage: { inputTokens: 17, outputTokens: 4 },
          }),
        }),
        "runtime-event-1",
      );
    } finally {
      legacy.close();
    }
    const sourceBytes = readFileSync(sourcePath);

    const db = openStore(join(testHome, "credential-safe-home"));
    try {
      importLegacy(db, sourcePath);
      const capture = db
        .prepare("SELECT payload_blob,payload_json FROM events WHERE source_id=?")
        .get("capture-1") as { payload_blob: Uint8Array | null; payload_json: string };
      expect(capture.payload_blob).toBeNull();
      expect(capture.payload_json).toContain("native ordinary text remains searchable");
      expect(capture.payload_json).not.toContain(genericCredential);
      expect(capture.payload_json).not.toContain(providerCredential);
      const capturePayload = JSON.parse(capture.payload_json) as {
        metadata: { detail: string; nested: string };
        archiveText: string;
      };
      expect(capturePayload.metadata.detail).toBe("ordinary metadata remains");
      expect(capturePayload.metadata.nested).not.toContain(genericCredential);
      expect(capturePayload.metadata.nested).not.toContain(providerCredential);
      const archivePayload = JSON.parse(capturePayload.archiveText) as {
        data: { usage: { inputTokens: number; outputTokens: number } };
      };
      expect(archivePayload.data.usage).toEqual({ inputTokens: 42, outputTokens: 9 });

      const runtimeEvent = db
        .prepare("SELECT payload_json FROM events WHERE source_id=?")
        .get("runtime-event-1")?.payload_json as string;
      expect(runtimeEvent).toContain("ordinary historical chat text remains searchable");
      expect(runtimeEvent).not.toContain(genericCredential);
      expect(runtimeEvent).not.toContain(providerCredential);
      const runtimePayload = JSON.parse(runtimeEvent) as { metadata: string };
      const runtimeMetadata = JSON.parse(runtimePayload.metadata) as {
        usage: { inputTokens: number; outputTokens: number };
      };
      expect(runtimeMetadata.usage).toEqual({ inputTokens: 17, outputTokens: 4 });
      expect(
        db
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get("ordinary AND historical")?.count,
      ).toBeGreaterThan(0);
      expect(
        db
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get('"uniquecredentialtail000000000"')?.count,
      ).toBe(0);
      expect(readFileSync(sourcePath).equals(sourceBytes)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("sanitizes existing v1 records before the v2 search backfill", () => {
    const home = join(testHome, "v1-backfill-home");
    const secret = "sk-ant-api03-backfillcredentialtail000000000";
    const initial = openStore(home);
    try {
      initial
        .prepare("INSERT INTO projects(id,root_path,name,created_at,updated_at) VALUES (?,?,?,?,?)")
        .run("project-v1", "/synthetic", "Project", "now", "now");
      initial
        .prepare("INSERT INTO tasks(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)")
        .run("task-v1", "project-v1", "Task", "now", "now");
      const nested = JSON.stringify({
        accessToken: "fixture-synthetic-credential",
        providerKey: secret,
        usage: { inputTokens: 31, outputTokens: 5 },
      });
      initial
        .prepare(`INSERT INTO events(project_id,task_id,sequence,kind,payload_json,payload_blob,created_at)
        VALUES (?,?,?,?,?,?,?)`)
        .run(
          "project-v1",
          "task-v1",
          1,
          "historical",
          JSON.stringify({
            text: "ordinary backfill text",
            nested,
          }),
          Buffer.from(secret),
          "now",
        );
      initial
        .prepare(
          "INSERT INTO messages(id,task_id,ordinal,role,content,created_at) VALUES (?,?,?,?,?,?)",
        )
        .run("message-v1", "task-v1", 1, "user", `ordinary chat text ${secret}`, "now");
      initial.exec(`
        DROP TRIGGER events_search_delete;
        DROP TRIGGER events_search_update;
        DROP TRIGGER events_search_insert;
        DROP TRIGGER messages_search_delete;
        DROP TRIGGER messages_search_update;
        DROP TRIGGER messages_search_insert;
        DROP TABLE history_fts;
        DROP TABLE history_search_documents;
        DELETE FROM commander_meta WHERE key='credential-redaction';
        PRAGMA user_version=1;
      `);
    } finally {
      initial.close();
    }

    const upgraded = openStore(home);
    try {
      expect(upgraded.prepare("PRAGMA user_version").get()?.user_version).toBe(
        LATEST_SCHEMA_VERSION,
      );
      const event = upgraded
        .prepare("SELECT payload_json,payload_blob FROM events WHERE kind='historical'")
        .get() as { payload_json: string; payload_blob: Uint8Array | null };
      expect(event.payload_blob).toBeNull();
      expect(event.payload_json).not.toContain("fixture-synthetic-credential");
      expect(event.payload_json).not.toContain(secret);
      const eventPayload = JSON.parse(event.payload_json) as { nested: string };
      const eventDetails = JSON.parse(eventPayload.nested) as {
        usage: { inputTokens: number; outputTokens: number };
      };
      expect(eventDetails.usage).toEqual({ inputTokens: 31, outputTokens: 5 });
      const message = upgraded.prepare("SELECT content FROM messages WHERE id='message-v1'").get()
        ?.content as string;
      expect(message).toBe("ordinary chat text [redacted]");
      expect(
        upgraded
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get("ordinary AND backfill")?.count,
      ).toBeGreaterThan(0);
      expect(
        upgraded
          .prepare("SELECT count(*) AS count FROM history_fts WHERE history_fts MATCH ?")
          .get('"backfillcredentialtail000000000"')?.count,
      ).toBe(0);
    } finally {
      upgraded.close();
    }
  });

  it("rejects unknown legacy versions and rolls back an invalid archive import", () => {
    const unknownPath = createLegacy("legacy-future.sqlite");
    const unknown = new DatabaseSync(unknownPath);
    unknown
      .prepare("INSERT INTO effect_sql_migrations(migration_id,name) VALUES (?,?)")
      .run(148, "Future");
    unknown.close();

    const home = join(testHome, "commander-home");
    const db = openStore(home);
    expect(() => importLegacy(db, unknownPath)).toThrow(/version 148 is not supported/);
    expect(db.prepare("SELECT count(*) AS count FROM projects").get()?.count).toBe(0);
    db.close();

    const corruptPath = createLegacy("legacy-corrupt.sqlite");
    const corrupt = new DatabaseSync(corruptPath);
    corrupt
      .prepare("UPDATE durable_payload_chunks SET byte_offset = 1 WHERE payload_id = ?")
      .run("payload-1");
    corrupt.close();

    const cleanTarget = openStore(join(testHome, "rollback-home"));
    expect(() => importLegacy(cleanTarget, corruptPath)).toThrow(/invalid chunk coverage/);
    expect(cleanTarget.prepare("SELECT count(*) AS count FROM projects").get()?.count).toBe(0);
    expect(cleanTarget.prepare("SELECT count(*) AS count FROM legacy_imports").get()?.count).toBe(
      0,
    );
    cleanTarget.close();
  });

  it("refuses a Commander database from a newer schema version", () => {
    const home = join(testHome, "future-home");
    const db = openStore(home);
    db.exec(`PRAGMA user_version = ${LATEST_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openStore(home)).toThrow(/newer than this runtime/);
  });
});
