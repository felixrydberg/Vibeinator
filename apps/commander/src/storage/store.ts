import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync, realpathSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactProviderCredentials } from "../../../../packages/shared/src/providerCredentials.ts";

const APPLICATION_ID = 0x434d4452;
export const LATEST_SCHEMA_VERSION = 16;
const MIN_SUPPORTED_LEGACY_VERSION = 141;
const MAX_SUPPORTED_LEGACY_VERSION = 147;
const SENSITIVE_KEY =
  /(token|secret|password|credential|authorization|cookie|private.?key|api.?key)/i;
const TOKEN_COUNT_KEYS = new Set([
  "tokens",
  "tokencount",
  "tokencounts",
  "inputtokens",
  "outputtokens",
  "cachedinputtokens",
  "thinkingtokens",
  "totalTokens".toLowerCase(),
  "prompttokens",
  "completiontokens",
  "reasoningtokens",
  "cachereadinputtokens",
  "cachecreationinputtokens",
  "inputtokencount",
  "outputtokencount",
  "totaltokencount",
]);
const MAX_SANITIZE_DEPTH = 64;
const CREDENTIAL_REDACTION_MARKER = "provider-credentials-v1";

function addColumnIfMissing(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((entry) => entry.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

type Migration = {
  readonly version: number;
  readonly sql?: string;
  readonly run?: (db: DatabaseSync) => void;
};

const migrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE commander_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) WITHOUT ROWID;
      INSERT INTO commander_meta(key, value) VALUES ('schema', 'commander');

      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL,
        name TEXT NOT NULL,
        objective TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        owner_pid INTEGER,
        owner_token TEXT,
        owner_started_at TEXT,
        owner_heartbeat_at TEXT,
        stop_requested_at TEXT,
        CHECK (
          (owner_pid IS NULL AND owner_token IS NULL AND owner_started_at IS NULL AND owner_heartbeat_at IS NULL)
          OR
          (owner_pid IS NOT NULL AND owner_token IS NOT NULL AND owner_started_at IS NOT NULL AND owner_heartbeat_at IS NOT NULL)
        )
      );

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        title TEXT NOT NULL,
        objective TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open'
          CHECK (status IN ('open', 'active', 'paused', 'blocked', 'completed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX tasks_project_order ON tasks(project_id, updated_at, id);

      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
        ordinal INTEGER NOT NULL CHECK (ordinal > 0),
        request_id TEXT,
        provider TEXT NOT NULL,
        model TEXT,
        session_ref TEXT,
        dispatch_text TEXT NOT NULL,
        delivery_state TEXT NOT NULL
          CHECK (delivery_state IN ('not-started', 'submitting', 'delivered', 'uncertain', 'not-delivered')),
        outcome TEXT
          CHECK (outcome IS NULL OR outcome IN ('completed', 'failed', 'cancelled', 'uncertain')),
        started_at TEXT,
        finished_at TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        UNIQUE(task_id, ordinal)
      );
      CREATE INDEX turns_task_order ON turns(task_id, ordinal);

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
        turn_id TEXT REFERENCES turns(id) ON DELETE RESTRICT,
        ordinal INTEGER NOT NULL CHECK (ordinal > 0),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        source_kind TEXT NOT NULL DEFAULT 'commander',
        source_id TEXT,
        source_sequence TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        UNIQUE(task_id, ordinal)
      );
      CREATE INDEX messages_task_order ON messages(task_id, ordinal);
      CREATE INDEX messages_turn_order ON messages(turn_id, ordinal);

      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
        task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
        turn_id TEXT REFERENCES turns(id) ON DELETE RESTRICT,
        request_id TEXT,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        payload_blob BLOB,
        created_at TEXT NOT NULL,
        history_layer TEXT NOT NULL DEFAULT 'commander'
          CHECK (history_layer IN ('projected', 'orchestration', 'native', 'commander')),
        source_kind TEXT NOT NULL DEFAULT 'commander',
        source_id TEXT,
        source_sequence TEXT,
        CHECK (project_id IS NOT NULL OR task_id IS NOT NULL),
        UNIQUE(task_id, sequence)
      );
      CREATE INDEX events_task_order ON events(task_id, sequence);
      CREATE UNIQUE INDEX events_project_order ON events(project_id, sequence) WHERE task_id IS NULL;
      CREATE INDEX events_turn_order ON events(turn_id, sequence);

      CREATE TABLE reconciliation (
        turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE RESTRICT,
        resolution TEXT NOT NULL
          CHECK (resolution IN ('not-delivered', 'delivered', 'completed', 'failed', 'cancelled')),
        evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
        note TEXT,
        resolved_at TEXT NOT NULL,
        resolved_by TEXT NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE provider_configs (
        provider TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(settings_json) AND json_type(settings_json) = 'object'),
        updated_at TEXT NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE provider_sessions (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
        task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        provenance TEXT NOT NULL CHECK (provenance IN ('created', 'imported')),
        historical_only INTEGER NOT NULL DEFAULT 0 CHECK (historical_only IN (0, 1)),
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        CHECK (historical_only = 1 OR provenance = 'created')
      );
      CREATE INDEX provider_sessions_task ON provider_sessions(task_id, provider, last_seen_at);

      CREATE TABLE summaries (
        id TEXT PRIMARY KEY,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project', 'task')),
        scope_id TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch > 0),
        revision INTEGER NOT NULL CHECK (revision > 0),
        content TEXT NOT NULL,
        source_event_seq INTEGER,
        metadata_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(metadata_json) AND json_type(metadata_json) = 'object'),
        created_at TEXT NOT NULL,
        UNIQUE(scope_kind, scope_id, epoch, revision)
      );
      CREATE INDEX summaries_scope_order ON summaries(scope_kind, scope_id, revision);

      CREATE TABLE summary_heads (
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project', 'task')),
        scope_id TEXT NOT NULL,
        summary_id TEXT NOT NULL REFERENCES summaries(id) ON DELETE RESTRICT,
        PRIMARY KEY(scope_kind, scope_id),
        UNIQUE(summary_id)
      ) WITHOUT ROWID;

      CREATE TABLE handoffs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
        source_turn_id TEXT REFERENCES turns(id) ON DELETE RESTRICT,
        source_event_seq INTEGER,
        target_provider TEXT,
        target_model TEXT,
        packet_json TEXT NOT NULL CHECK (json_valid(packet_json)),
        prepared_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(prepared_json) AND json_type(prepared_json) = 'object'),
        status TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
        created_at TEXT NOT NULL
      );
      CREATE INDEX handoffs_task_order ON handoffs(task_id, created_at, id);

      CREATE TABLE usage (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
        turn_id TEXT REFERENCES turns(id) ON DELETE RESTRICT,
        period_start TEXT,
        period_end TEXT,
        metric TEXT NOT NULL,
        value REAL NOT NULL,
        unit TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
        observed_at TEXT NOT NULL
      );
      CREATE INDEX usage_provider_period ON usage(provider, period_start, observed_at);

      CREATE TABLE legacy_imports (
        source_digest TEXT PRIMARY KEY,
        source_version INTEGER NOT NULL,
        imported_at TEXT NOT NULL,
        counts_json TEXT NOT NULL CHECK (json_valid(counts_json))
      ) WITHOUT ROWID;
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE history_search_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_type TEXT NOT NULL CHECK (record_type IN ('message', 'event')),
        record_id TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
        project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
        content TEXT NOT NULL,
        CHECK (task_id IS NOT NULL OR project_id IS NOT NULL),
        UNIQUE(record_type, record_id)
      );
      CREATE INDEX history_search_task ON history_search_documents(task_id, id);
      CREATE INDEX history_search_project ON history_search_documents(project_id, id);

      CREATE VIRTUAL TABLE history_fts USING fts5(
        content,
        content='history_search_documents',
        content_rowid='id',
        tokenize='unicode61'
      );

      CREATE TRIGGER history_search_insert AFTER INSERT ON history_search_documents BEGIN
        INSERT INTO history_fts(rowid, content) VALUES (NEW.id, NEW.content);
      END;
      CREATE TRIGGER history_search_update AFTER UPDATE OF content ON history_search_documents BEGIN
        INSERT INTO history_fts(history_fts, rowid, content) VALUES ('delete', OLD.id, OLD.content);
        INSERT INTO history_fts(rowid, content) VALUES (NEW.id, NEW.content);
      END;
      CREATE TRIGGER history_search_delete BEFORE DELETE ON history_search_documents BEGIN
        INSERT INTO history_fts(history_fts, rowid, content) VALUES ('delete', OLD.id, OLD.content);
      END;

      CREATE TRIGGER messages_search_insert AFTER INSERT ON messages BEGIN
        INSERT INTO history_search_documents(record_type, record_id, task_id, project_id, content)
        SELECT 'message', NEW.id, NEW.task_id, task.project_id, NEW.content
        FROM tasks AS task WHERE task.id = NEW.task_id;
      END;
      CREATE TRIGGER messages_search_update AFTER UPDATE OF task_id, content ON messages BEGIN
        UPDATE history_search_documents
        SET task_id = NEW.task_id,
            project_id = (SELECT project_id FROM tasks WHERE id = NEW.task_id),
            content = NEW.content
        WHERE record_type = 'message' AND record_id = OLD.id;
      END;
      CREATE TRIGGER messages_search_delete AFTER DELETE ON messages BEGIN
        DELETE FROM history_search_documents WHERE record_type = 'message' AND record_id = OLD.id;
      END;

      CREATE TRIGGER events_search_insert AFTER INSERT ON events BEGIN
        INSERT INTO history_search_documents(record_type, record_id, task_id, project_id, content)
        VALUES (
          'event',
          CAST(NEW.id AS TEXT),
          NEW.task_id,
          COALESCE(NEW.project_id, (SELECT project_id FROM tasks WHERE id = NEW.task_id)),
          NEW.payload_json
        );
      END;
      CREATE TRIGGER events_search_update AFTER UPDATE OF task_id, project_id, payload_json ON events BEGIN
        UPDATE history_search_documents
        SET task_id = NEW.task_id,
            project_id = COALESCE(NEW.project_id, (SELECT project_id FROM tasks WHERE id = NEW.task_id)),
            content = NEW.payload_json
        WHERE record_type = 'event' AND record_id = CAST(OLD.id AS TEXT);
      END;
      CREATE TRIGGER events_search_delete AFTER DELETE ON events BEGIN
        DELETE FROM history_search_documents
        WHERE record_type = 'event' AND record_id = CAST(OLD.id AS TEXT);
      END;

      INSERT INTO history_search_documents(record_type, record_id, task_id, project_id, content)
      SELECT 'message', message.id, message.task_id, task.project_id, message.content
      FROM messages AS message JOIN tasks AS task ON task.id = message.task_id;
      INSERT INTO history_search_documents(record_type, record_id, task_id, project_id, content)
      SELECT 'event', CAST(event.id AS TEXT), event.task_id,
        COALESCE(event.project_id, task.project_id), event.payload_json
      FROM events AS event LEFT JOIN tasks AS task ON task.id = event.task_id;
      INSERT INTO history_fts(history_fts) VALUES ('rebuild');
    `,
  },
  {
    version: 3,
    run: (db) => {
      addColumnIfMissing(
        db,
        "tasks",
        "permission_profile",
        "TEXT NOT NULL DEFAULT 'read-only' CHECK (permission_profile IN ('read-only', 'workspace-write'))",
      );
      addColumnIfMissing(
        db,
        "turns",
        "permission_profile",
        "TEXT NOT NULL DEFAULT 'read-only' CHECK (permission_profile IN ('read-only', 'workspace-write'))",
      );
    },
  },
  {
    version: 4,
    run: (db) => {
      addColumnIfMissing(db, "tasks", "pinned_instruction", "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(db, "tasks", "pinned_path", "TEXT");
      addColumnIfMissing(db, "turns", "pinned_instruction", "TEXT");
      addColumnIfMissing(db, "turns", "pinned_path", "TEXT");
    },
  },
  {
    version: 5,
    run: (db) => {
      addColumnIfMissing(db, "tasks", "worktree_path", "TEXT");
      addColumnIfMissing(db, "tasks", "worktree_branch", "TEXT");
      addColumnIfMissing(db, "tasks", "worktree_base", "TEXT");
      addColumnIfMissing(db, "turns", "execution_root", "TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS owner_leases (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
          execution_root TEXT NOT NULL,
          owner_pid INTEGER NOT NULL,
          owner_token TEXT NOT NULL,
          owner_started_at TEXT NOT NULL,
          owner_heartbeat_at TEXT NOT NULL,
          stop_requested_at TEXT,
          PRIMARY KEY (project_id, execution_root)
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 6,
    run: (db) => {
      addColumnIfMissing(
        db,
        "tasks",
        "kind",
        "TEXT NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard', 'seat'))",
      );
      db.exec(`
        CREATE TABLE IF NOT EXISTS panels (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
          prompt TEXT NOT NULL,
          providers_json TEXT NOT NULL CHECK (json_valid(providers_json)),
          judge_provider TEXT NOT NULL,
          judge_model TEXT,
          judge_task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
          judge_turn_id TEXT REFERENCES turns(id) ON DELETE RESTRICT,
          judge_text TEXT NOT NULL DEFAULT '',
          cross_vendor INTEGER NOT NULL DEFAULT 0 CHECK (cross_vendor IN (0, 1)),
          seat_results_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(seat_results_json)),
          status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
          created_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS panels_project_order ON panels(project_id, created_at DESC, id);
      `);
    },
  },
  {
    version: 7,
    run: (db) => {
      addColumnIfMissing(db, "tasks", "finish_condition", "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing(
        db,
        "turns",
        "finish_verdict",
        "TEXT CHECK (finish_verdict IS NULL OR finish_verdict IN ('met', 'not-met', 'inconclusive'))",
      );
      addColumnIfMissing(db, "turns", "finish_evidence", "TEXT");
    },
  },
  {
    version: 8,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS turn_artifacts (
          id TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE RESTRICT,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
          kind TEXT NOT NULL CHECK (kind IN ('screenshot', 'video', 'trace', 'decision-log', 'pr-link', 'file')),
          path_or_url TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL CHECK (source IN ('activity', 'workspace', 'output')),
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS turn_artifacts_task_order ON turn_artifacts(task_id, created_at DESC, id);
        CREATE INDEX IF NOT EXISTS turn_artifacts_turn_order ON turn_artifacts(turn_id, id);
      `);
    },
  },
  {
    version: 9,
    run: (db) => {
      db.exec(
        "CREATE INDEX IF NOT EXISTS usage_task_turn ON usage(task_id,turn_id,metric) WHERE unit='tokens'",
      );
    },
  },
  {
    version: 10,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS workflows (
          id TEXT PRIMARY KEY,
          active_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
          kind TEXT NOT NULL CHECK(kind IN ('feature','bug')),
          tier INTEGER NOT NULL CHECK(tier BETWEEN 1 AND 4),
          pstack INTEGER NOT NULL,
          use_worktrees INTEGER NOT NULL,
          selected_turn_id TEXT REFERENCES turns(id),
          routes_json TEXT NOT NULL DEFAULT '[]',
          phase TEXT NOT NULL,
          checkpoint TEXT NOT NULL DEFAULT '',
          last_turn_id TEXT REFERENCES turns(id)
        );
        CREATE TABLE IF NOT EXISTS workflow_plans (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id),
          workflow_id TEXT NOT NULL REFERENCES workflows(id),
          provider TEXT NOT NULL,
          model TEXT,
          ordinal INTEGER NOT NULL,
          planner_pid INTEGER NOT NULL,
          turn_id TEXT UNIQUE REFERENCES turns(id),
          error TEXT,
          UNIQUE(workflow_id,ordinal)
        );
        CREATE TABLE IF NOT EXISTS workflow_requests (
          request_id TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL,
          workflow_id TEXT NOT NULL REFERENCES workflows(id)
        );
      `);
    },
  },
  {
    version: 11,
    run: (db) => {
      if (!columnsFor(db, "projects").has("github_repo"))
        db.exec("ALTER TABLE projects ADD COLUMN github_repo TEXT");
    },
  },
  {
    version: 12,
    run: (db) => {
      if (!columnsFor(db, "projects").has("pstack_enabled"))
        db.exec(
          "ALTER TABLE projects ADD COLUMN pstack_enabled INTEGER NOT NULL DEFAULT 0 CHECK (pstack_enabled IN (0,1))",
        );
    },
  },
  {
    version: 13,
    run: (db) => {
      if (!columnsFor(db, "workflows").has("github_issue_json"))
        db.exec("ALTER TABLE workflows ADD COLUMN github_issue_json TEXT");
    },
  },
  {
    version: 14,
    run: (db) => addColumnIfMissing(db, "projects", "deleted_at", "TEXT"),
  },
  {
    version: 15,
    run: (db) => {
      addColumnIfMissing(db, "tasks", "archived_at", "TEXT");
      addColumnIfMissing(db, "tasks", "deleted_at", "TEXT");
    },
  },
  {
    version: 16,
    run: (db) =>
      addColumnIfMissing(
        db,
        "tasks",
        "unread",
        "INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0,1))",
      ),
  },
];

export interface ImportCounts {
  projects: number;
  tasks: number;
  turns: number;
  messages: number;
  events: number;
  sessions: number;
  summaries: number;
  handoffs: number;
  usage: number;
}

type SqlValue = null | string | number | bigint | Uint8Array;
type SqlRow = Record<string, SqlValue>;

function rows(db: DatabaseSync, sql: string, ...parameters: SqlValue[]): Iterable<SqlRow> {
  return db.prepare(sql).iterate(...parameters) as Iterable<SqlRow>;
}

function value(row: SqlRow, key: string): SqlValue {
  return row[key] ?? null;
}

function stringValue(row: SqlRow, key: string): string {
  const found = value(row, key);
  if (typeof found !== "string") throw new Error(`Legacy record has invalid ${key}.`);
  return found;
}

function nullableString(row: SqlRow, key: string): string | null {
  const found = value(row, key);
  if (found === null) return null;
  if (typeof found !== "string") throw new Error(`Legacy record has invalid ${key}.`);
  return found;
}

function numberValue(row: SqlRow, key: string): number {
  const found = value(row, key);
  if (typeof found !== "number" || !Number.isSafeInteger(found)) {
    throw new Error(`Legacy record has invalid ${key}.`);
  }
  return found;
}

function nullableNumber(row: SqlRow, key: string): number | null {
  const found = value(row, key);
  if (found === null) return null;
  if (typeof found !== "number" || !Number.isSafeInteger(found)) {
    throw new Error(`Legacy record has invalid ${key}.`);
  }
  return found;
}

function sanitizeValue(value: unknown, depth = 0): { value: unknown; changed: boolean } {
  if (depth > MAX_SANITIZE_DEPTH)
    throw new Error("Legacy JSON exceeds the supported nesting depth.");
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {}
    if (parsed !== undefined) {
      const nested = sanitizeValue(parsed, depth + 1);
      if (nested.changed) return { value: JSON.stringify(nested.value), changed: true };
    }
    const redacted = redactProviderCredentials(value);
    return { value: redacted, changed: redacted !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const result = value.map((item) => {
      const sanitized = sanitizeValue(item, depth + 1);
      changed ||= sanitized.changed;
      return sanitized.value;
    });
    return { value: result, changed };
  }
  if (typeof value !== "object" || value === null) return { value, changed: false };
  const result: Record<string, unknown> = {};
  let changed = false;
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = key.replace(/[^A-Za-z0-9]/gu, "").toLowerCase();
    if (!TOKEN_COUNT_KEYS.has(normalizedKey) && SENSITIVE_KEY.test(key)) {
      changed = true;
      continue;
    }
    const sanitized = sanitizeValue(child, depth + 1);
    result[key] = sanitized.value;
    changed ||= sanitized.changed;
  }
  return { value: result, changed };
}

function jsonObject(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeValue(value).value;
  if (typeof sanitized !== "object" || sanitized === null || Array.isArray(sanitized)) return {};
  return sanitized as Record<string, unknown>;
}

function safeJson(text: string | null): string {
  if (text === null) return "{}";
  const parsed: unknown = JSON.parse(text);
  const sanitized = sanitizeValue(parsed);
  return sanitized.changed ? JSON.stringify(sanitized.value) : text;
}

function safeHistoricalText(text: string): string {
  const sanitized = sanitizeValue(text);
  return typeof sanitized.value === "string" ? sanitized.value : text;
}

function sanitizeStoredTextColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  keyColumn = "id",
): void {
  if (!tableExists(db, table)) return;
  for (const record of rows(
    db,
    `SELECT ${keyColumn} AS record_id, ${column} AS text_value FROM ${table}`,
  )) {
    const text = record.text_value;
    if (typeof text !== "string") continue;
    const safeText = safeHistoricalText(text);
    if (safeText !== text) {
      db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${keyColumn}=?`).run(
        safeText,
        record.record_id ?? null,
      );
    }
  }
}

function sanitizeStoredJsonColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  keyColumn = "id",
): void {
  if (!tableExists(db, table)) return;
  for (const record of rows(
    db,
    `SELECT ${keyColumn} AS record_id, ${column} AS json_text FROM ${table}`,
  )) {
    const jsonText = record.json_text;
    if (typeof jsonText !== "string") continue;
    const safeText = safeJson(jsonText);
    if (safeText !== jsonText) {
      db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${keyColumn}=?`).run(
        safeText,
        record.record_id ?? null,
      );
    }
  }
}

function ensureCredentialSafeHistory(db: DatabaseSync): void {
  const marker = db
    .prepare("SELECT value FROM commander_meta WHERE key = 'credential-redaction'")
    .get()?.value;
  if (marker === CREDENTIAL_REDACTION_MARKER) return;

  transaction(db, () => {
    for (const [table, column, keyColumn] of [
      ["projects", "name", "id"],
      ["projects", "objective", "id"],
      ["tasks", "title", "id"],
      ["tasks", "objective", "id"],
      ["messages", "content", "id"],
      ["turns", "dispatch_text", "id"],
      ["summaries", "content", "id"],
      ["provider_sessions", "native_session_id", "id"],
    ] as const) {
      sanitizeStoredTextColumn(db, table, column, keyColumn);
    }
    for (const [table, column, keyColumn] of [
      ["events", "payload_json", "id"],
      ["messages", "metadata_json", "id"],
      ["turns", "metadata_json", "id"],
      ["provider_sessions", "metadata_json", "id"],
      ["summaries", "metadata_json", "id"],
      ["handoffs", "packet_json", "id"],
      ["handoffs", "prepared_json", "id"],
      ["handoffs", "evidence_json", "id"],
      ["reconciliation", "evidence_json", "turn_id"],
      ["provider_configs", "settings_json", "provider"],
    ] as const) {
      sanitizeStoredJsonColumn(db, table, column, keyColumn);
    }
    db.prepare("UPDATE events SET payload_blob=NULL WHERE payload_blob IS NOT NULL").run();
    db.prepare(
      `INSERT INTO commander_meta(key,value) VALUES ('credential-redaction',?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(CREDENTIAL_REDACTION_MARKER);
  });
}

function hashFile(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (const file of [path, `${path}-wal`]) {
    hash.update(file === path ? "database\0" : "wal\0");
    if (!existsSync(file)) {
      hash.update("missing\0");
      continue;
    }
    const fd = openSync(file, "r");
    try {
      let bytesRead: number;
      do {
        bytesRead = readSync(fd, buffer, 0, buffer.length, null);
        if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
      } while (bytesRead > 0);
    } finally {
      closeSync(fd);
    }
  }
  return hash.digest("hex");
}

function assertCommanderDatabase(db: DatabaseSync): void {
  const applicationId = Number(db.prepare("PRAGMA application_id").get()?.application_id ?? 0);
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (applicationId !== APPLICATION_ID || version < 1 || version > LATEST_SCHEMA_VERSION) {
    throw new Error("The target is not a supported Commander database.");
  }
}

let nestedTransactionId = 0;

export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction;
  const savepoint = `commander_sp_${++nestedTransactionId}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (
      typeof result === "object" &&
      result !== null &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      throw new TypeError("SQLite transactions must complete synchronously.");
    }
    db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec(
        nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : "ROLLBACK",
      );
    } catch (rollbackError) {
      const failure = new Error("Commander transaction and rollback failed.", {
        cause: rollbackError,
      });
      Object.defineProperty(failure, "transactionError", { value: error });
      throw failure;
    }
    throw error;
  }
}

function migrate(db: DatabaseSync): void {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
  if (version > LATEST_SCHEMA_VERSION) {
    throw new Error(`Commander database version ${version} is newer than this runtime.`);
  }
  const userTables = Number(
    db
      .prepare(
        "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .get()?.count ?? 0,
  );
  if (version === 0 && userTables !== 0) {
    throw new Error("Refusing to initialize an unrecognized SQLite database as Commander.");
  }
  if (version > 0) {
    const applicationId = Number(db.prepare("PRAGMA application_id").get()?.application_id ?? 0);
    const marker = db.prepare("SELECT value FROM commander_meta WHERE key = 'schema'").get()?.value;
    if (applicationId !== APPLICATION_ID || marker !== "commander") {
      throw new Error("Commander database identity check failed.");
    }
  }
  if (version === LATEST_SCHEMA_VERSION) {
    ensureCredentialSafeHistory(db);
    return;
  }
  transaction(db, () => {
    for (const migration of migrations) {
      const currentVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
      if (migration.version <= currentVersion) continue;
      if (migration.sql) db.exec(migration.sql);
      if (migration.run) migration.run(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    }
    ensureCredentialSafeHistory(db);
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
  });
}

export function openStore(home?: string): DatabaseSync {
  const dataHome = home ?? process.env.VIBEINATOR_HOME ?? join(homedir(), ".vibeinator");
  const databasePath = join(resolve(dataHome), "userdata", "commander.sqlite");
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    migrate(db);
    assertCommanderDatabase(db);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function sourceVersion(db: DatabaseSync): number {
  const tracker = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
    )
    .get();
  if (!tracker) throw new Error("Legacy database has no supported migration tracker.");
  const version = Number(
    db.prepare("SELECT max(migration_id) AS version FROM effect_sql_migrations").get()?.version ??
      0,
  );
  if (version < MIN_SUPPORTED_LEGACY_VERSION || version > MAX_SUPPORTED_LEGACY_VERSION) {
    throw new Error(
      `Legacy database version ${version} is not supported; expected ${MIN_SUPPORTED_LEGACY_VERSION} through ${MAX_SUPPORTED_LEGACY_VERSION}.`,
    );
  }
  return version;
}

function columnsFor(source: DatabaseSync, table: string): Set<string> {
  return new Set(
    (source.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
      (column) => column.name,
    ),
  );
}

function assertLegacySchema(source: DatabaseSync): void {
  const required: Record<string, readonly string[]> = {
    projection_projects: ["project_id", "title", "workspace_root", "created_at", "updated_at"],
    projection_threads: ["thread_id", "project_id", "title", "created_at", "updated_at"],
    projection_thread_messages: ["message_id", "thread_id", "role", "text", "created_at"],
    projection_turns: [
      "row_id",
      "thread_id",
      "state",
      "requested_at",
      "started_at",
      "completed_at",
    ],
    orchestration_events: [
      "sequence",
      "event_id",
      "aggregate_kind",
      "stream_id",
      "event_type",
      "occurred_at",
      "payload_json",
    ],
  };
  for (const [table, columns] of Object.entries(required)) {
    const exists = source
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) throw new Error(`Legacy database is missing ${table}.`);
    const actualColumns = columnsFor(source, table);
    if (columns.some((column) => !actualColumns.has(column))) {
      throw new Error(`Legacy database has an unsupported ${table} schema.`);
    }
  }
}

function assertLegacyHealthy(source: DatabaseSync): void {
  const integrity = source.prepare("PRAGMA integrity_check").get();
  if (integrity?.integrity_check !== "ok")
    throw new Error("Legacy database integrity check failed.");
  if (source.prepare("PRAGMA foreign_key_check").get() !== undefined) {
    throw new Error("Legacy database has foreign key violations.");
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

function legacyId(kind: string, ownerId: string, sourceId: string): string {
  const tuple = Buffer.from(JSON.stringify([ownerId, sourceId])).toString("base64url");
  return `legacy:${kind}:${tuple}`;
}

function optionalColumn(
  source: DatabaseSync,
  table: string,
  column: string,
  alias = column,
): string {
  return columnsFor(source, table).has(column) ? `${column} AS ${alias}` : `NULL AS ${alias}`;
}

function blobText(value: SqlValue): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (typeof value === "string") return value;
  throw new Error("Legacy message text is not UTF-8 data.");
}

function decodeJsonString(value: SqlValue): string {
  const decoded: unknown = JSON.parse(blobText(value));
  if (typeof decoded !== "string")
    throw new Error("Legacy encoded message text is not a JSON string.");
  return decoded;
}

function legacyMessageText(source: DatabaseSync, taskId: string, messageId: string): string {
  const message = source
    .prepare(
      `SELECT CAST(text AS BLOB) AS text_bytes,
              CAST(text_json AS BLOB) AS text_json_bytes
       FROM projection_thread_messages WHERE thread_id = ? AND message_id = ?`,
    )
    .get(taskId, messageId) as SqlRow | undefined;
  if (!message) return "";
  let text =
    value(message, "text_json_bytes") === null
      ? blobText(value(message, "text_bytes"))
      : decodeJsonString(value(message, "text_json_bytes"));
  if (tableExists(source, "message_text_chunks")) {
    const chunkRows = source.prepare(
      `SELECT CAST(text_json AS BLOB) AS text_json_bytes
       FROM message_text_chunks WHERE thread_id = ? AND message_id = ? ORDER BY event_sequence`,
    );
    for (const chunk of chunkRows.iterate(taskId, messageId) as Iterable<SqlRow>) {
      text += decodeJsonString(value(chunk, "text_json_bytes"));
    }
  }
  return text;
}

function safeHistoricalReference(value: string | null): string | null {
  if (value === null || redactProviderCredentials(value) !== value) return null;
  return value;
}

function safeResumeCursor(text: string | null): Record<string, string> | null {
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const cursor: Record<string, string> = {};
  for (const key of ["threadId", "sessionId"] as const) {
    const nativeId = typeof record[key] === "string" ? safeHistoricalReference(record[key]) : null;
    if (nativeId !== null && nativeId.length > 0) cursor[key] = nativeId;
  }
  return Object.keys(cursor).length > 0 ? cursor : null;
}

function nextEventSequence(sequences: Map<string, number>, taskId: string): number {
  const next = (sequences.get(taskId) ?? 0) + 1;
  sequences.set(taskId, next);
  return next;
}

function readNativePayload(
  source: DatabaseSync,
  payloadId: string,
  expectedByteLength: number,
  expectedChunkCount: number,
  expectedHash: string,
): Buffer {
  const chunks: Uint8Array[] = [];
  const digest = createHash("sha256");
  let expectedOffset = 0;
  let expectedIndex = 0;
  const stmt = source.prepare(
    `SELECT chunk_index,byte_offset,byte_length,sha256,bytes
     FROM durable_payload_chunks WHERE payload_id = ? ORDER BY chunk_index`,
  );
  for (const chunk of stmt.iterate(payloadId) as Iterable<SqlRow>) {
    const bytes = value(chunk, "bytes");
    if (!(bytes instanceof Uint8Array))
      throw new Error(`Native payload ${payloadId} has invalid bytes.`);
    if (
      numberValue(chunk, "chunk_index") !== expectedIndex ||
      numberValue(chunk, "byte_offset") !== expectedOffset ||
      numberValue(chunk, "byte_length") !== bytes.byteLength ||
      createHash("sha256").update(bytes).digest("hex") !== stringValue(chunk, "sha256")
    ) {
      throw new Error(`Native payload ${payloadId} has invalid chunk coverage.`);
    }
    digest.update(bytes);
    chunks.push(new Uint8Array(bytes));
    expectedOffset += bytes.byteLength;
    expectedIndex++;
  }
  if (
    expectedIndex !== expectedChunkCount ||
    expectedOffset !== expectedByteLength ||
    digest.digest("hex") !== expectedHash
  ) {
    throw new Error(`Native payload ${payloadId} is incomplete or has a checksum mismatch.`);
  }
  return Buffer.concat(chunks);
}

function decodeNativeArchiveText(
  payload: Uint8Array | null,
  encoding: string | null,
): string | null {
  if (
    payload === null ||
    !encoding ||
    !["utf8", "utf8-text", "utf8-json"].includes(encoding.toLowerCase())
  ) {
    return null;
  }
  try {
    return safeHistoricalText(new TextDecoder("utf-8", { fatal: true }).decode(payload));
  } catch {
    return null;
  }
}

function insertLegacyEvent(
  db: DatabaseSync,
  taskId: string,
  sequence: number,
  kind: string,
  payloadJson: string,
  createdAt: string,
  historyLayer: "projected" | "orchestration" | "native",
  sourceKind: string,
  sourceId: string,
  sourceSequence: string | null,
  turnId: string | null = null,
): void {
  db.prepare(
    `INSERT INTO events(task_id,turn_id,sequence,kind,payload_json,payload_blob,created_at,
      history_layer,source_kind,source_id,source_sequence)
     VALUES (?,?,?,?,?,NULL,?,?,?,?,?)`,
  ).run(
    taskId,
    turnId,
    sequence,
    kind,
    payloadJson,
    createdAt,
    historyLayer,
    sourceKind,
    sourceId,
    sourceSequence,
  );
}

function insertLegacyProjectEvent(
  db: DatabaseSync,
  projectId: string,
  sequence: number,
  kind: string,
  payloadJson: string,
  createdAt: string,
  sourceKind: string,
  sourceId: string,
  sourceSequence: string | null,
): void {
  db.prepare(
    `INSERT INTO events(project_id,sequence,kind,payload_json,created_at,history_layer,source_kind,source_id,source_sequence)
     VALUES (?,?,?,?,?,'orchestration',?,?,?)`,
  ).run(projectId, sequence, kind, payloadJson, createdAt, sourceKind, sourceId, sourceSequence);
}

export function importLegacy(db: DatabaseSync, sourcePath: string): ImportCounts {
  assertCommanderDatabase(db);
  const absoluteSource = realpathSync(sourcePath);
  const targetFile = db
    .prepare("PRAGMA database_list")
    .all()
    .find((row) => row.name === "main")?.file;
  if (
    typeof targetFile === "string" &&
    targetFile.length > 0 &&
    resolve(targetFile) === resolve(absoluteSource)
  ) {
    throw new Error("Legacy import source and Commander target must be different files.");
  }

  const digest = hashFile(absoluteSource);
  const known = db
    .prepare("SELECT counts_json FROM legacy_imports WHERE source_digest = ?")
    .get(digest);
  if (known && typeof known.counts_json === "string") {
    const parsed: unknown = JSON.parse(known.counts_json);
    if (typeof parsed !== "object" || parsed === null)
      throw new Error("Stored import receipt is invalid.");
    return parsed as ImportCounts;
  }

  const legacy = new DatabaseSync(absoluteSource, { readOnly: true });
  legacy.exec("PRAGMA query_only = ON; BEGIN");
  try {
    const version = sourceVersion(legacy);
    assertLegacySchema(legacy);
    assertLegacyHealthy(legacy);

    const counts: ImportCounts = {
      projects: 0,
      tasks: 0,
      turns: 0,
      messages: 0,
      events: 0,
      sessions: 0,
      summaries: 0,
      handoffs: 0,
      usage: 0,
    };
    const now = new Date().toISOString();
    const projectIds = new Set<string>();
    const taskProjects = new Map<string, string>();
    const taskEventSequences = new Map<string, number>();
    const projectEventSequences = new Map<string, number>();
    const turnIds = new Map<string, Map<string, string>>();
    const deliveryTurnsByEventSequence = new Map<number, string>();

    transaction(db, () => {
      const projectColumns = columnsFor(legacy, "projection_projects");
      const projectDeleted = projectColumns.has("deleted_at") ? "WHERE deleted_at IS NULL" : "";
      for (const row of rows(
        legacy,
        `SELECT project_id,title,workspace_root,created_at,updated_at
         FROM projection_projects ${projectDeleted} ORDER BY project_id`,
      )) {
        const id = stringValue(row, "project_id");
        db.prepare(
          `INSERT INTO projects(id,root_path,name,created_at,updated_at)
           VALUES (?,?,?,?,?)`,
        ).run(
          id,
          stringValue(row, "workspace_root"),
          safeHistoricalText(stringValue(row, "title")),
          stringValue(row, "created_at"),
          stringValue(row, "updated_at"),
        );
        projectIds.add(id);
        projectEventSequences.set(id, 0);
        counts.projects++;
      }

      const threadSessions = new Map<
        string,
        { provider: string; nativeId: string; metadata: string; at: string }
      >();
      if (tableExists(legacy, "projection_thread_sessions")) {
        const sessionColumns = columnsFor(legacy, "projection_thread_sessions");
        for (const row of rows(
          legacy,
          `SELECT thread_id,provider_name,${optionalColumn(legacy, "projection_thread_sessions", "provider_session_id")},
                  ${optionalColumn(legacy, "projection_thread_sessions", "provider_thread_id")},updated_at,
                  ${sessionColumns.has("runtime_mode") ? "runtime_mode" : "NULL AS runtime_mode"},
                  ${sessionColumns.has("last_activity_at") ? "last_activity_at" : "NULL AS last_activity_at"},
                  ${sessionColumns.has("provider_instance_id") ? "provider_instance_id" : "NULL AS provider_instance_id"}
           FROM projection_thread_sessions WHERE provider_name IS NOT NULL
           ORDER BY thread_id`,
        )) {
          const taskId = stringValue(row, "thread_id");
          const provider = stringValue(row, "provider_name");
          const nativeId =
            safeHistoricalReference(nullableString(row, "provider_session_id")) ??
            safeHistoricalReference(nullableString(row, "provider_thread_id"));
          if (!nativeId) continue;
          const at = stringValue(row, "updated_at");
          const metadata = JSON.stringify(
            jsonObject({
              providerThreadId: nullableString(row, "provider_thread_id"),
              runtimeMode: nullableString(row, "runtime_mode"),
              lastActivityAt: nullableString(row, "last_activity_at"),
              providerInstanceId: nullableString(row, "provider_instance_id"),
            }),
          );
          threadSessions.set(taskId, { provider, nativeId, metadata, at });
        }
      }

      const runtimeSessions = new Map<
        string,
        {
          provider: string;
          adapter: string;
          status: string;
          nativeId: string;
          metadata: string;
          at: string;
        }
      >();
      if (tableExists(legacy, "provider_session_runtime")) {
        const runtimeColumns = columnsFor(legacy, "provider_session_runtime");
        const cursorColumn = runtimeColumns.has("resume_cursor_json")
          ? "resume_cursor_json"
          : "NULL AS resume_cursor_json";
        for (const row of rows(
          legacy,
          `SELECT thread_id,provider_name,adapter_key,status,last_seen_at,${cursorColumn},
                  ${optionalColumn(legacy, "provider_session_runtime", "runtime_mode")},
                  ${optionalColumn(legacy, "provider_session_runtime", "lifecycle_generation")},
                  ${optionalColumn(legacy, "provider_session_runtime", "provider_instance_id")}
           FROM provider_session_runtime ORDER BY thread_id`,
        )) {
          const taskId = stringValue(row, "thread_id");
          const cursor = safeResumeCursor(nullableString(row, "resume_cursor_json"));
          const threadSession = threadSessions.get(taskId);
          const nativeId = cursor?.threadId ?? cursor?.sessionId ?? threadSession?.nativeId;
          if (!nativeId) continue;
          const at = stringValue(row, "last_seen_at");
          const provider = stringValue(row, "provider_name");
          const adapter = stringValue(row, "adapter_key");
          const status = stringValue(row, "status");
          const metadata = JSON.stringify(
            jsonObject({
              adapterKey: adapter,
              status,
              runtimeMode: nullableString(row, "runtime_mode"),
              lifecycleGeneration: nullableString(row, "lifecycle_generation"),
              providerInstanceId: nullableString(row, "provider_instance_id"),
              resumeCursor: cursor,
            }),
          );
          runtimeSessions.set(taskId, { provider, adapter, status, nativeId, metadata, at });
        }
      }

      const threadColumns = columnsFor(legacy, "projection_threads");
      const threadDeleted = threadColumns.has("deleted_at") ? "AND deleted_at IS NULL" : "";
      for (const row of rows(
        legacy,
        `SELECT thread_id,project_id,title,created_at,updated_at,
                ${optionalColumn(legacy, "projection_threads", "goal")},
                ${optionalColumn(legacy, "projection_threads", "settled_at")},
                ${optionalColumn(legacy, "projection_threads", "goal_paused_at")},
                ${optionalColumn(legacy, "projection_threads", "goal_started_at")},
                ${optionalColumn(legacy, "projection_threads", "archived_at")}
         FROM projection_threads WHERE 1=1 ${threadDeleted} ORDER BY project_id,created_at,thread_id`,
      )) {
        const id = stringValue(row, "thread_id");
        const projectId = stringValue(row, "project_id");
        if (!projectIds.has(projectId)) continue;
        const settledAt = nullableString(row, "settled_at");
        const pausedAt =
          nullableString(row, "goal_paused_at") ??
          nullableString(row, "goal_started_at") ??
          nullableString(row, "archived_at");
        const status = settledAt ? "completed" : pausedAt ? "paused" : "open";
        db.prepare(
          `INSERT INTO tasks(id,project_id,title,objective,status,created_at,updated_at,completed_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        ).run(
          id,
          projectId,
          safeHistoricalText(stringValue(row, "title")),
          safeHistoricalText(nullableString(row, "goal") ?? ""),
          status,
          stringValue(row, "created_at"),
          stringValue(row, "updated_at"),
          settledAt,
        );
        taskProjects.set(id, projectId);
        taskEventSequences.set(id, 0);
        turnIds.set(id, new Map());
        counts.tasks++;

        const session = threadSessions.get(id);
        if (session) {
          db.prepare(
            `INSERT INTO provider_sessions(id,provider,native_session_id,project_id,task_id,metadata_json,
              provenance,historical_only,first_seen_at,last_seen_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            legacyId("session", id, session.nativeId),
            session.provider,
            session.nativeId,
            projectId,
            id,
            session.metadata,
            "imported",
            1,
            session.at,
            session.at,
          );
          counts.sessions++;
        }
        const runtimeSession = runtimeSessions.get(id);
        if (runtimeSession) {
          db.prepare(
            `INSERT INTO provider_sessions(id,provider,native_session_id,project_id,task_id,metadata_json,
              provenance,historical_only,first_seen_at,last_seen_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            legacyId("runtime-session", id, runtimeSession.nativeId),
            runtimeSession.provider,
            runtimeSession.nativeId,
            projectId,
            id,
            runtimeSession.metadata,
            "imported",
            1,
            runtimeSession.at,
            runtimeSession.at,
          );
          counts.sessions++;
        }
      }

      const turnRows = rows(
        legacy,
        `SELECT row_id,thread_id,${optionalColumn(legacy, "projection_turns", "turn_id")},
                ${optionalColumn(legacy, "projection_turns", "pending_message_id")},
                ${optionalColumn(legacy, "projection_turns", "assistant_message_id")},
                state,requested_at,started_at,completed_at
         FROM projection_turns ORDER BY thread_id,row_id`,
      );
      for (const row of turnRows) {
        const taskId = stringValue(row, "thread_id");
        if (!taskProjects.has(taskId)) continue;
        const rowId = numberValue(row, "row_id");
        const legacyTurnId = nullableString(row, "turn_id");
        const sourceTurnId = legacyTurnId ?? `row-${rowId}`;
        const turnId = legacyId("turn", taskId, sourceTurnId);
        const taskTurnIds = turnIds.get(taskId)!;
        const ordinal = taskTurnIds.size + 1;
        const pendingMessageId = nullableString(row, "pending_message_id");
        const dispatchText = pendingMessageId
          ? safeHistoricalText(legacyMessageText(legacy, taskId, pendingMessageId))
          : "";
        const state = stringValue(row, "state").toLowerCase();
        const hasAssistant =
          columnsFor(legacy, "projection_turns").has("assistant_message_id") &&
          nullableString(row, "assistant_message_id") !== null;
        let deliveryState:
          | "not-started"
          | "submitting"
          | "delivered"
          | "uncertain"
          | "not-delivered" = "uncertain";
        let outcome: "completed" | "failed" | "cancelled" | "uncertain" | null = "uncertain";
        if (["complete", "completed", "succeeded", "success"].includes(state)) {
          deliveryState = "delivered";
          outcome = "completed";
        } else if (["failed", "error"].includes(state)) {
          deliveryState = "delivered";
          outcome = "failed";
        } else if (["cancelled", "canceled"].includes(state)) {
          deliveryState = "delivered";
          outcome = "cancelled";
        } else if (["created", "queued", "not-started"].includes(state)) {
          deliveryState = "not-started";
          outcome = null;
        } else if (hasAssistant) {
          deliveryState = "delivered";
          outcome = null;
        }

        db.prepare(
          `INSERT INTO turns(id,task_id,ordinal,provider,model,session_ref,dispatch_text,delivery_state,
            outcome,started_at,finished_at,metadata_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          turnId,
          taskId,
          ordinal,
          "unknown",
          null,
          null,
          dispatchText,
          deliveryState,
          outcome,
          nullableString(row, "started_at"),
          nullableString(row, "completed_at"),
          JSON.stringify({
            legacyTurnId,
            legacyState: state,
            requestedAt: nullableString(row, "requested_at"),
            imported: true,
            resumeAllowed: false,
          }),
        );
        taskTurnIds.set(sourceTurnId, turnId);
        if (legacyTurnId) taskTurnIds.set(legacyTurnId, turnId);
        counts.turns++;
      }

      if (tableExists(legacy, "orchestration_event_deliveries")) {
        const reconciliationsExist = tableExists(legacy, "provider_delivery_reconciliations");
        const unresolvedQuery = reconciliationsExist
          ? `SELECT delivery.thread_id,delivery.event_sequence,delivery.state,delivery.consumer_name
             FROM orchestration_event_deliveries AS delivery
             LEFT JOIN provider_delivery_reconciliations AS reconciliation
               ON reconciliation.consumer_name = delivery.consumer_name
              AND reconciliation.event_sequence = delivery.event_sequence
             WHERE delivery.consumer_name = 'provider-command-reactor.v1'
               AND delivery.state <> 'succeeded' AND reconciliation.reconciliation_id IS NULL
             ORDER BY delivery.event_sequence`
          : `SELECT thread_id,event_sequence,state,consumer_name FROM orchestration_event_deliveries
             WHERE consumer_name = 'provider-command-reactor.v1' AND state <> 'succeeded'
             ORDER BY event_sequence`;
        for (const delivery of rows(legacy, unresolvedQuery)) {
          const taskId = stringValue(delivery, "thread_id");
          if (!taskProjects.has(taskId)) continue;
          const sourceSequence = numberValue(delivery, "event_sequence");
          const sourceEvent = legacy
            .prepare(
              "SELECT event_id,payload_json FROM orchestration_events WHERE sequence = ? AND stream_id = ?",
            )
            .get(sourceSequence, taskId) as
            | { event_id?: string; payload_json?: string }
            | undefined;
          if (
            typeof sourceEvent?.event_id !== "string" ||
            typeof sourceEvent.payload_json !== "string"
          ) {
            throw new Error(`Legacy delivery ${sourceSequence} has no source event.`);
          }
          const parsedPayload: unknown = JSON.parse(sourceEvent.payload_json);
          const payloadRecord =
            typeof parsedPayload === "object" && parsedPayload !== null
              ? (parsedPayload as Record<string, unknown>)
              : {};
          const legacyTurnId =
            typeof payloadRecord.turnId === "string" ? payloadRecord.turnId : null;
          const existingTurnId = legacyTurnId ? turnIds.get(taskId)?.get(legacyTurnId) : null;
          let turnId = existingTurnId;
          if (turnId) {
            db.prepare(
              `UPDATE turns SET delivery_state='uncertain',outcome='uncertain',
                metadata_json=json_set(metadata_json,'$.reconcileRequired',json('true'),
                  '$.sourceEventId',?,'$.sourceEventSequence',?,'$.legacyDeliveryState',?)
               WHERE id = ?`,
            ).run(sourceEvent.event_id, sourceSequence, stringValue(delivery, "state"), turnId);
          } else {
            turnId = legacyId("uncertain-turn", taskId, sourceEvent.event_id);
            const taskTurnIds = turnIds.get(taskId)!;
            const ordinal = taskTurnIds.size + 1;
            db.prepare(
              `INSERT INTO turns(id,task_id,ordinal,provider,dispatch_text,delivery_state,outcome,metadata_json)
               VALUES (?,?,?,'unknown','', 'uncertain','uncertain',?)`,
            ).run(
              turnId,
              taskId,
              ordinal,
              JSON.stringify({
                imported: true,
                resumeAllowed: false,
                reconcileRequired: true,
                sourceEventId: sourceEvent.event_id,
                sourceEventSequence: sourceSequence,
                legacyDeliveryState: stringValue(delivery, "state"),
                consumerName: stringValue(delivery, "consumer_name"),
              }),
            );
            taskTurnIds.set(`delivery:${sourceSequence}`, turnId);
            counts.turns++;
          }
          deliveryTurnsByEventSequence.set(sourceSequence, turnId);
        }
      }

      const messageOrdinal = new Map<string, number>();
      const messageColumns = columnsFor(legacy, "projection_thread_messages");
      const messageOrder = messageColumns.has("sequence")
        ? "CASE WHEN sequence IS NULL THEN 1 ELSE 0 END,sequence,created_at,message_id"
        : "created_at,message_id";
      for (const row of rows(
        legacy,
        `SELECT message_id,thread_id,${optionalColumn(legacy, "projection_thread_messages", "turn_id")},
                role,CAST(text AS BLOB) AS text_bytes,
                ${messageColumns.has("text_json") ? "CAST(text_json AS BLOB) AS text_json_bytes" : "NULL AS text_json_bytes"},
                created_at,${optionalColumn(legacy, "projection_thread_messages", "sequence")}
         FROM projection_thread_messages
         ORDER BY thread_id,${messageOrder}`,
      )) {
        const taskId = stringValue(row, "thread_id");
        if (!taskProjects.has(taskId)) continue;
        const sourceId = stringValue(row, "message_id");
        const messageId = legacyId("message", taskId, sourceId);
        const sourceTurnId = nullableString(row, "turn_id");
        const turnId = sourceTurnId ? (turnIds.get(taskId)?.get(sourceTurnId) ?? null) : null;
        const ordinal = (messageOrdinal.get(taskId) ?? 0) + 1;
        messageOrdinal.set(taskId, ordinal);
        const sourceSequence = nullableNumber(row, "sequence");
        let content =
          value(row, "text_json_bytes") === null
            ? blobText(value(row, "text_bytes"))
            : decodeJsonString(value(row, "text_json_bytes"));
        if (tableExists(legacy, "message_text_chunks")) {
          const chunkQuery = legacy.prepare(
            `SELECT CAST(text_json AS BLOB) AS text_json_bytes
             FROM message_text_chunks WHERE thread_id = ? AND message_id = ? ORDER BY event_sequence`,
          );
          for (const chunk of chunkQuery.iterate(taskId, sourceId) as Iterable<SqlRow>) {
            content += decodeJsonString(value(chunk, "text_json_bytes"));
          }
        }
        content = safeHistoricalText(content);
        db.prepare(
          `INSERT INTO messages(id,task_id,turn_id,ordinal,role,content,created_at,source_kind,source_id,
            source_sequence,metadata_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          messageId,
          taskId,
          turnId,
          ordinal,
          stringValue(row, "role"),
          content,
          stringValue(row, "created_at"),
          "vibeinator_projection",
          sourceId,
          sourceSequence === null ? null : String(sourceSequence),
          "{}",
        );
        counts.messages++;
      }

      for (const row of rows(
        legacy,
        `SELECT sequence,event_id,stream_id,event_type,occurred_at,payload_json
         FROM orchestration_events WHERE aggregate_kind = 'project' ORDER BY sequence`,
      )) {
        const projectId = stringValue(row, "stream_id");
        if (!projectIds.has(projectId)) continue;
        const sequence = (projectEventSequences.get(projectId) ?? 0) + 1;
        projectEventSequences.set(projectId, sequence);
        insertLegacyProjectEvent(
          db,
          projectId,
          sequence,
          stringValue(row, "event_type"),
          safeJson(stringValue(row, "payload_json")),
          stringValue(row, "occurred_at"),
          "vibeinator_orchestration",
          stringValue(row, "event_id"),
          String(numberValue(row, "sequence")),
        );
        counts.events++;
      }

      for (const row of rows(
        legacy,
        `SELECT sequence,event_id,aggregate_kind,stream_id,event_type,occurred_at,payload_json
         FROM orchestration_events WHERE aggregate_kind = 'thread' ORDER BY sequence`,
      )) {
        const taskId = stringValue(row, "stream_id");
        if (!taskProjects.has(taskId)) continue;
        const payload = safeJson(stringValue(row, "payload_json"));
        const sourceSequence = numberValue(row, "sequence");
        const turnIdCandidate = (() => {
          const parsed: unknown = JSON.parse(payload);
          if (typeof parsed !== "object" || parsed === null) return null;
          const parsedRecord = parsed as Record<string, unknown>;
          return typeof parsedRecord.turnId === "string" ? parsedRecord.turnId : null;
        })();
        insertLegacyEvent(
          db,
          taskId,
          nextEventSequence(taskEventSequences, taskId),
          stringValue(row, "event_type"),
          payload,
          stringValue(row, "occurred_at"),
          "orchestration",
          "vibeinator_orchestration",
          stringValue(row, "event_id"),
          String(sourceSequence),
          turnIdCandidate
            ? (turnIds.get(taskId)?.get(turnIdCandidate) ??
                deliveryTurnsByEventSequence.get(sourceSequence) ??
                null)
            : (deliveryTurnsByEventSequence.get(sourceSequence) ?? null),
        );
        counts.events++;
      }

      if (tableExists(legacy, "projection_thread_activities")) {
        const activityColumns = columnsFor(legacy, "projection_thread_activities");
        const activityOrder = activityColumns.has("sequence")
          ? "thread_id,sequence,activity_id"
          : "thread_id,created_at,activity_id";
        for (const row of rows(
          legacy,
          `SELECT activity_id,thread_id,${optionalColumn(legacy, "projection_thread_activities", "turn_id")},
                  tone,kind,summary,payload_json,created_at,${optionalColumn(legacy, "projection_thread_activities", "sequence")}
           FROM projection_thread_activities ORDER BY ${activityOrder}`,
        )) {
          const taskId = stringValue(row, "thread_id");
          if (!taskProjects.has(taskId)) continue;
          const sourcePayload = JSON.parse(safeJson(stringValue(row, "payload_json"))) as unknown;
          const payload = JSON.stringify({
            tone: stringValue(row, "tone"),
            summary: stringValue(row, "summary"),
            payload: sourcePayload,
          });
          const sourceTurnId = nullableString(row, "turn_id");
          const sourceSequence = nullableNumber(row, "sequence");
          insertLegacyEvent(
            db,
            taskId,
            nextEventSequence(taskEventSequences, taskId),
            stringValue(row, "kind"),
            payload,
            stringValue(row, "created_at"),
            "projected",
            "vibeinator_projection_activity",
            stringValue(row, "activity_id"),
            sourceSequence === null ? null : String(sourceSequence),
            sourceTurnId ? (turnIds.get(taskId)?.get(sourceTurnId) ?? null) : null,
          );
          counts.events++;
        }
      }

      if (tableExists(legacy, "provider_runtime_events")) {
        for (const row of rows(
          legacy,
          `SELECT sequence,event_id,thread_id,turn_id,event_type,event_json,persisted_at
           FROM provider_runtime_events ORDER BY sequence`,
        )) {
          const taskId = stringValue(row, "thread_id");
          if (!taskProjects.has(taskId)) continue;
          const legacyTurnId = nullableString(row, "turn_id");
          insertLegacyEvent(
            db,
            taskId,
            nextEventSequence(taskEventSequences, taskId),
            stringValue(row, "event_type"),
            safeJson(stringValue(row, "event_json")),
            stringValue(row, "persisted_at"),
            "native",
            "vibeinator_provider_runtime_event",
            stringValue(row, "event_id"),
            String(numberValue(row, "sequence")),
            legacyTurnId ? (turnIds.get(taskId)?.get(legacyTurnId) ?? null) : null,
          );
          counts.events++;
        }
      }

      if (tableExists(legacy, "native_captures") && tableExists(legacy, "durable_payloads")) {
        const captures = rows(
          legacy,
          `SELECT capture.capture_id,capture.thread_id,capture.provider,capture.provider_instance_id,
                  capture.runtime_session_id,capture.lifecycle_generation,capture.ingress_ordinal,
                  capture.metadata_json,capture.payload_id,capture.committed_at,
                  payload.encoding,payload.byte_length,payload.chunk_count,payload.sha256
           FROM native_captures AS capture
           LEFT JOIN durable_payloads AS payload ON payload.payload_id = capture.payload_id
           ORDER BY capture.capture_sequence`,
        );
        for (const row of captures) {
          const taskId = stringValue(row, "thread_id");
          if (!taskProjects.has(taskId)) continue;
          const captureId = stringValue(row, "capture_id");
          const payloadId = nullableString(row, "payload_id");
          let blob: Uint8Array | null = null;
          if (payloadId) {
            blob = readNativePayload(
              legacy,
              payloadId,
              numberValue(row, "byte_length"),
              numberValue(row, "chunk_count"),
              stringValue(row, "sha256"),
            );
          }
          const metadata = safeJson(stringValue(row, "metadata_json"));
          const encoding = nullableString(row, "encoding");
          const payload = JSON.stringify({
            metadata: JSON.parse(metadata),
            encoding,
            payloadId,
            byteLength: nullableNumber(row, "byte_length"),
            archiveText: decodeNativeArchiveText(blob, encoding),
          });
          insertLegacyEvent(
            db,
            taskId,
            nextEventSequence(taskEventSequences, taskId),
            "provider-native-capture",
            payload,
            stringValue(row, "committed_at"),
            "native",
            "vibeinator_native_capture",
            captureId,
            String(numberValue(row, "ingress_ordinal")),
            null,
          );
          counts.events++;
          const sessionId = safeHistoricalReference(nullableString(row, "runtime_session_id"));
          if (sessionId) {
            const provider = stringValue(row, "provider");
            const projectId = taskProjects.get(taskId)!;
            const timestamp = stringValue(row, "committed_at");
            db.prepare(
              `INSERT INTO provider_sessions(id,provider,native_session_id,project_id,task_id,metadata_json,
                provenance,historical_only,first_seen_at,last_seen_at)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
            ).run(
              legacyId("capture-session", taskId, captureId),
              provider,
              sessionId,
              projectId,
              taskId,
              JSON.stringify({
                providerInstanceId: stringValue(row, "provider_instance_id"),
                lifecycleGeneration: stringValue(row, "lifecycle_generation"),
              }),
              "imported",
              1,
              timestamp,
              timestamp,
            );
            counts.sessions++;
          }
        }
      }

      if (tableExists(legacy, "summary_scopes") && tableExists(legacy, "summary_revisions")) {
        for (const row of rows(
          legacy,
          `SELECT revision_id,scope_key,epoch,revision,record_json FROM summary_revisions ORDER BY sequence`,
        )) {
          const recordJson = stringValue(row, "record_json");
          const parsed: unknown = JSON.parse(recordJson);
          if (typeof parsed !== "object" || parsed === null) continue;
          const record = parsed as Record<string, unknown>;
          const scope =
            typeof record.scope === "object" && record.scope !== null
              ? (record.scope as Record<string, unknown>)
              : null;
          const projectId = scope && typeof scope.projectId === "string" ? scope.projectId : null;
          const isProject = scope?.kind === "project";
          const taskId = scope && typeof scope.threadId === "string" ? scope.threadId : null;
          if (
            !projectId ||
            !projectIds.has(projectId) ||
            (!isProject && (!taskId || !taskProjects.has(taskId)))
          )
            continue;
          const scopeKind = isProject ? "project" : "task";
          const scopeId = isProject ? projectId : taskId!;
          if (typeof record.text !== "string" || typeof record.createdAt !== "string") continue;
          const watermark =
            typeof record.processedThrough === "object" && record.processedThrough !== null
              ? (record.processedThrough as Record<string, unknown>)
              : {};
          const sourceEventSeq =
            typeof watermark.orchestrationSequence === "number" &&
            Number.isSafeInteger(watermark.orchestrationSequence)
              ? watermark.orchestrationSequence
              : null;
          db.prepare(
            `INSERT INTO summaries(id,scope_kind,scope_id,epoch,revision,content,source_event_seq,metadata_json,created_at)
             VALUES (?,?,?,?,?,?,?,?,?)`,
          ).run(
            stringValue(row, "revision_id"),
            scopeKind,
            scopeId,
            numberValue(row, "epoch"),
            numberValue(row, "revision"),
            safeHistoricalText(record.text),
            sourceEventSeq,
            JSON.stringify(jsonObject(record)),
            record.createdAt,
          );
          counts.summaries++;
        }
        for (const row of rows(
          legacy,
          `SELECT scope_key,project_id,thread_id,head_revision_id FROM summary_scopes
           WHERE head_revision_id IS NOT NULL ORDER BY scope_key`,
        )) {
          const projectId = stringValue(row, "project_id");
          const taskId = nullableString(row, "thread_id");
          const scopeKind = taskId === null ? "project" : "task";
          const scopeId = taskId ?? projectId;
          const summaryId = stringValue(row, "head_revision_id");
          const headExists = db
            .prepare(
              "SELECT 1 AS present FROM summaries WHERE id = ? AND scope_kind = ? AND scope_id = ?",
            )
            .get(summaryId, scopeKind, scopeId);
          if (headExists) {
            db.prepare(
              "INSERT INTO summary_heads(scope_kind,scope_id,summary_id) VALUES (?,?,?)",
            ).run(scopeKind, scopeId, summaryId);
          }
        }
      }

      if (tableExists(legacy, "handoff_packets")) {
        for (const row of rows(
          legacy,
          `SELECT packet_id,thread_id,event_sequence,provider,record_json,prepared_json,sequence
           FROM handoff_packets ORDER BY sequence`,
        )) {
          const taskId = stringValue(row, "thread_id");
          if (!taskProjects.has(taskId)) continue;
          const recordJson = stringValue(row, "record_json");
          const preparedJson = stringValue(row, "prepared_json");
          const outcomes = tableExists(legacy, "handoff_outcomes")
            ? legacy
                .prepare(
                  "SELECT outcome,occurred_at FROM handoff_outcomes WHERE packet_id = ? ORDER BY sequence",
                )
                .all(stringValue(row, "packet_id"))
            : [];
          const sourceSequence = numberValue(row, "event_sequence");
          const sourceEventId = legacy
            .prepare("SELECT event_id FROM orchestration_events WHERE sequence = ?")
            .get(sourceSequence)?.event_id;
          const packet: unknown = JSON.parse(recordJson);
          const packetRecord =
            typeof packet === "object" && packet !== null
              ? (packet as Record<string, unknown>)
              : {};
          const createdAt =
            typeof packetRecord.createdAt === "string" ? packetRecord.createdAt : now;
          db.prepare(
            `INSERT INTO handoffs(id,task_id,source_turn_id,source_event_seq,target_provider,target_model,packet_json,prepared_json,status,evidence_json,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            stringValue(row, "packet_id"),
            taskId,
            null,
            null,
            stringValue(row, "provider"),
            typeof packetRecord.targetModel === "string" ? packetRecord.targetModel : null,
            safeJson(recordJson),
            safeJson(preparedJson),
            "historical",
            JSON.stringify({
              legacySourceEventId: typeof sourceEventId === "string" ? sourceEventId : null,
              legacySourceEventSequence: sourceSequence,
              outcomes: outcomes.map((item) => ({
                outcome: item.outcome,
                occurredAt: item.occurred_at,
              })),
            }),
            createdAt,
          );
          counts.handoffs++;
        }
      }

      if (tableExists(legacy, "profile_stats_claude_legacy_usage")) {
        for (const row of rows(
          legacy,
          `SELECT thread_id,turn_id,tokens FROM profile_stats_claude_legacy_usage ORDER BY thread_id,turn_id`,
        )) {
          const taskId = stringValue(row, "thread_id");
          if (!taskProjects.has(taskId)) continue;
          const legacyTurnId = stringValue(row, "turn_id");
          const turnId = turnIds.get(taskId)?.get(legacyTurnId) ?? null;
          if (!turnId) continue;
          const tokenCount = numberValue(row, "tokens");
          const observedAt = db
            .prepare("SELECT COALESCE(finished_at,started_at) AS time FROM turns WHERE id = ?")
            .get(turnId)?.time;
          db.prepare(
            `INSERT INTO usage(id,provider,task_id,turn_id,metric,value,unit,evidence_json,observed_at)
             VALUES (?,?,?,?,?,?,?,?,?)`,
          ).run(
            `legacy-usage:claude:${turnId}`,
            "claude",
            taskId,
            turnId,
            "tokens",
            tokenCount,
            "tokens",
            JSON.stringify({ source: "profile_stats_claude_legacy_usage" }),
            typeof observedAt === "string" ? observedAt : now,
          );
          counts.usage++;
        }
      }

      db.prepare(
        "INSERT INTO legacy_imports(source_digest,source_version,imported_at,counts_json) VALUES (?,?,?,?)",
      ).run(digest, version, now, JSON.stringify(counts));

      if (hashFile(absoluteSource) !== digest) {
        throw new Error(
          "Legacy database changed during import; the Commander transaction was rolled back.",
        );
      }
    });
    return counts;
  } finally {
    legacy.exec("ROLLBACK");
    legacy.close();
  }
}
