pub mod importer;

use crate::credentials::{sanitize_historical_text, sanitize_json_text, CredentialError};
use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const APPLICATION_ID: i32 = 0x434d_4452;
pub const LATEST_SCHEMA_VERSION: i32 = 18;
const CREDENTIAL_REDACTION_MARKER: &str = "provider-credentials-v1";

static NESTED_TX_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("SQLite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Credential sanitization error: {0}")]
    Credential(#[from] CredentialError),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Validation(String),
}

pub fn user_home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE") {
            if !profile.is_empty() {
                return PathBuf::from(profile);
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home);
            }
        }
        if let (Some(drive), Some(path)) =
            (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH"))
        {
            let mut combined = drive;
            combined.push(path);
            if !combined.is_empty() {
                return PathBuf::from(combined);
            }
        }
        PathBuf::from("C:\\")
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            if !home.is_empty() {
                return PathBuf::from(home);
            }
        }
        PathBuf::from("/")
    }
}

pub fn resolve_commander_home(home: Option<&str>) -> PathBuf {
    let raw = home
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("VIBEINATOR_HOME").map(PathBuf::from))
        .unwrap_or_else(|| user_home_dir().join(".vibeinator"));
    if raw.is_absolute() {
        raw
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(raw)
    }
}

pub fn commander_database_path(home: Option<&str>) -> PathBuf {
    resolve_commander_home(home)
        .join("userdata")
        .join("commander.sqlite")
}

pub fn transaction<T, E, F>(conn: &Connection, f: F) -> Result<T, E>
where
    E: From<rusqlite::Error>,
    F: FnOnce(&Connection) -> Result<T, E>,
{
    let nested = !conn.is_autocommit();
    let savepoint = format!(
        "commander_sp_{}",
        NESTED_TX_COUNTER.fetch_add(1, Ordering::Relaxed) + 1
    );
    if nested {
        conn.execute_batch(&format!("SAVEPOINT {savepoint}"))?;
    } else {
        conn.execute_batch("BEGIN IMMEDIATE")?;
    }
    match f(conn) {
        Ok(value) => {
            if nested {
                conn.execute_batch(&format!("RELEASE SAVEPOINT {savepoint}"))?;
            } else {
                conn.execute_batch("COMMIT")?;
            }
            Ok(value)
        }
        Err(err) => {
            let rollback_sql = if nested {
                format!("ROLLBACK TO SAVEPOINT {savepoint}; RELEASE SAVEPOINT {savepoint}")
            } else {
                "ROLLBACK".to_owned()
            };
            let _ = conn.execute_batch(&rollback_sql);
            Err(err)
        }
    }
}

pub(crate) fn table_exists(conn: &Connection, table: &str) -> Result<bool, rusqlite::Error> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            params![table],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

pub(crate) fn columns_for(
    conn: &Connection,
    table: &str,
) -> Result<HashSet<String>, rusqlite::Error> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
    let mut set = HashSet::new();
    for col in rows {
        set.insert(col?);
    }
    Ok(set)
}

fn add_column_if_missing(
    conn: &Connection,
    table: &str,
    column: &str,
    definition: &str,
) -> Result<(), rusqlite::Error> {
    if columns_for(conn, table)?.contains(column) {
        return Ok(());
    }
    conn.execute_batch(&format!(
        "ALTER TABLE {table} ADD COLUMN {column} {definition}"
    ))
}

fn pragma_i32(conn: &Connection, pragma: &str) -> Result<i32, rusqlite::Error> {
    conn.query_row(&format!("PRAGMA {pragma}"), [], |row| row.get::<_, i32>(0))
}

const MIGRATION_1_SQL: &str = r#"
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
"#;

const MIGRATION_2_SQL: &str = r#"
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
"#;

fn apply_migration(conn: &Connection, version: i32) -> Result<(), rusqlite::Error> {
    match version {
        1 => conn.execute_batch(MIGRATION_1_SQL)?,
        2 => conn.execute_batch(MIGRATION_2_SQL)?,
        3 => {
            add_column_if_missing(
                conn,
                "tasks",
                "permission_profile",
                "TEXT NOT NULL DEFAULT 'read-only' CHECK (permission_profile IN ('read-only', 'workspace-write'))",
            )?;
            add_column_if_missing(
                conn,
                "turns",
                "permission_profile",
                "TEXT NOT NULL DEFAULT 'read-only' CHECK (permission_profile IN ('read-only', 'workspace-write'))",
            )?;
        }
        4 => {
            add_column_if_missing(
                conn,
                "tasks",
                "pinned_instruction",
                "TEXT NOT NULL DEFAULT ''",
            )?;
            add_column_if_missing(conn, "tasks", "pinned_path", "TEXT")?;
            add_column_if_missing(conn, "turns", "pinned_instruction", "TEXT")?;
            add_column_if_missing(conn, "turns", "pinned_path", "TEXT")?;
        }
        5 => {
            add_column_if_missing(conn, "tasks", "worktree_path", "TEXT")?;
            add_column_if_missing(conn, "tasks", "worktree_branch", "TEXT")?;
            add_column_if_missing(conn, "tasks", "worktree_base", "TEXT")?;
            add_column_if_missing(conn, "turns", "execution_root", "TEXT")?;
            conn.execute_batch(
                r#"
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
                "#,
            )?;
        }
        6 => {
            add_column_if_missing(
                conn,
                "tasks",
                "kind",
                "TEXT NOT NULL DEFAULT 'standard' CHECK (kind IN ('standard', 'seat'))",
            )?;
            conn.execute_batch(
                r#"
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
                "#,
            )?;
        }
        7 => {
            add_column_if_missing(
                conn,
                "tasks",
                "finish_condition",
                "TEXT NOT NULL DEFAULT ''",
            )?;
            add_column_if_missing(
                conn,
                "turns",
                "finish_verdict",
                "TEXT CHECK (finish_verdict IS NULL OR finish_verdict IN ('met', 'not-met', 'inconclusive'))",
            )?;
            add_column_if_missing(conn, "turns", "finish_evidence", "TEXT")?;
        }
        8 => {
            conn.execute_batch(
                r#"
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
                "#,
            )?;
        }
        9 => {
            conn.execute_batch(
                "CREATE INDEX IF NOT EXISTS usage_task_turn ON usage(task_id,turn_id,metric) WHERE unit='tokens';",
            )?;
        }
        10 => {
            conn.execute_batch(
                r#"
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
                "#,
            )?;
        }
        11 => add_column_if_missing(conn, "projects", "github_repo", "TEXT")?,
        12 => add_column_if_missing(
            conn,
            "projects",
            "pstack_enabled",
            "INTEGER NOT NULL DEFAULT 0 CHECK (pstack_enabled IN (0,1))",
        )?,
        13 => add_column_if_missing(conn, "workflows", "github_issue_json", "TEXT")?,
        14 => add_column_if_missing(conn, "projects", "deleted_at", "TEXT")?,
        15 => {
            add_column_if_missing(conn, "tasks", "archived_at", "TEXT")?;
            add_column_if_missing(conn, "tasks", "deleted_at", "TEXT")?;
        }
        16 => add_column_if_missing(
            conn,
            "tasks",
            "unread",
            "INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0,1))",
        )?,
        17 => conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS approvals (
              id TEXT PRIMARY KEY,
              turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE RESTRICT,
              task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
              provider TEXT NOT NULL,
              kind TEXT NOT NULL CHECK (kind IN ('command', 'file-change', 'file-read', 'other')),
              target TEXT NOT NULL,
              reason TEXT,
              outside_sandbox INTEGER NOT NULL CHECK (outside_sandbox IN (0,1)),
              can_allow_thread INTEGER NOT NULL CHECK (can_allow_thread IN (0,1)),
              state TEXT NOT NULL CHECK (state IN ('pending', 'allowed', 'declined', 'expired')),
              answer TEXT CHECK (answer IS NULL OR answer IN ('allow-once', 'allow-thread', 'decline')),
              decided_by TEXT,
              answer_request_id TEXT,
              requested_at TEXT NOT NULL,
              answered_at TEXT,
              CHECK (state != 'allowed' OR decided_by IN ('user', 'thread-rule', 'skill-folder')),
              CHECK ((state = 'pending') = (decided_by IS NULL))
            );
            CREATE INDEX IF NOT EXISTS approvals_task_order ON approvals(task_id, requested_at);
            CREATE INDEX IF NOT EXISTS approvals_pending ON approvals(turn_id) WHERE state = 'pending';
            "#,
        )?,
        // SQLite cannot change a CHECK in place, so each column is replaced.
        18 => {
            for table in ["tasks", "turns"] {
                conn.execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN permission_profile_18 TEXT NOT NULL DEFAULT 'read-only' CHECK (permission_profile_18 IN ('read-only', 'auto', 'workspace-write'));
                     UPDATE {table} SET permission_profile_18 = permission_profile;
                     ALTER TABLE {table} DROP COLUMN permission_profile;
                     ALTER TABLE {table} RENAME COLUMN permission_profile_18 TO permission_profile;"
                ))?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn sanitize_stored_text_column(
    conn: &Connection,
    table: &str,
    column: &str,
    key_column: &str,
) -> Result<(), StorageError> {
    if !table_exists(conn, table)? {
        return Ok(());
    }
    let updates: Vec<(SqlValue, String)> = {
        let mut stmt = conn.prepare(&format!("SELECT {key_column}, {column} FROM {table}"))?;
        let mut rows = stmt.query([])?;
        let mut pending = Vec::new();
        while let Some(row) = rows.next()? {
            let key: SqlValue = row.get(0)?;
            let val: SqlValue = row.get(1)?;
            if let SqlValue::Text(text) = val {
                let safe = sanitize_historical_text(&text)?;
                if safe != text {
                    pending.push((key, safe));
                }
            }
        }
        pending
    };
    if !updates.is_empty() {
        let mut update = conn.prepare(&format!(
            "UPDATE {table} SET {column} = ?1 WHERE {key_column} = ?2"
        ))?;
        for (key, safe) in updates {
            update.execute(params![safe, key])?;
        }
    }
    Ok(())
}

fn sanitize_stored_json_column(
    conn: &Connection,
    table: &str,
    column: &str,
    key_column: &str,
) -> Result<(), StorageError> {
    if !table_exists(conn, table)? {
        return Ok(());
    }
    let updates: Vec<(SqlValue, String)> = {
        let mut stmt = conn.prepare(&format!("SELECT {key_column}, {column} FROM {table}"))?;
        let mut rows = stmt.query([])?;
        let mut pending = Vec::new();
        while let Some(row) = rows.next()? {
            let key: SqlValue = row.get(0)?;
            let val: SqlValue = row.get(1)?;
            if let SqlValue::Text(json_text) = val {
                let safe = sanitize_json_text(Some(&json_text))?;
                if safe != json_text {
                    pending.push((key, safe));
                }
            }
        }
        pending
    };
    if !updates.is_empty() {
        let mut update = conn.prepare(&format!(
            "UPDATE {table} SET {column} = ?1 WHERE {key_column} = ?2"
        ))?;
        for (key, safe) in updates {
            update.execute(params![safe, key])?;
        }
    }
    Ok(())
}

pub fn ensure_credential_safe_history(conn: &Connection) -> Result<(), StorageError> {
    let marker: Option<String> = conn
        .query_row(
            "SELECT value FROM commander_meta WHERE key = 'credential-redaction'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if marker.as_deref() == Some(CREDENTIAL_REDACTION_MARKER) {
        return Ok(());
    }

    transaction(conn, |tx| -> Result<(), StorageError> {
        for (table, column, key_column) in [
            ("projects", "name", "id"),
            ("projects", "objective", "id"),
            ("tasks", "title", "id"),
            ("tasks", "objective", "id"),
            ("messages", "content", "id"),
            ("turns", "dispatch_text", "id"),
            ("summaries", "content", "id"),
            ("provider_sessions", "native_session_id", "id"),
        ] {
            sanitize_stored_text_column(tx, table, column, key_column)?;
        }
        for (table, column, key_column) in [
            ("events", "payload_json", "id"),
            ("messages", "metadata_json", "id"),
            ("turns", "metadata_json", "id"),
            ("provider_sessions", "metadata_json", "id"),
            ("summaries", "metadata_json", "id"),
            ("handoffs", "packet_json", "id"),
            ("handoffs", "prepared_json", "id"),
            ("handoffs", "evidence_json", "id"),
            ("reconciliation", "evidence_json", "turn_id"),
            ("provider_configs", "settings_json", "provider"),
        ] {
            sanitize_stored_json_column(tx, table, column, key_column)?;
        }
        tx.execute(
            "UPDATE events SET payload_blob = NULL WHERE payload_blob IS NOT NULL",
            [],
        )?;
        tx.execute(
            "INSERT INTO commander_meta(key, value) VALUES ('credential-redaction', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![CREDENTIAL_REDACTION_MARKER],
        )?;
        Ok(())
    })
}

pub fn assert_commander_database(conn: &Connection) -> Result<(), StorageError> {
    let application_id = pragma_i32(conn, "application_id")?;
    let version = pragma_i32(conn, "user_version")?;
    if application_id != APPLICATION_ID || !(1..=LATEST_SCHEMA_VERSION).contains(&version) {
        return Err(StorageError::Validation(
            "The target is not a supported Commander database.".to_owned(),
        ));
    }
    Ok(())
}

fn migrate(conn: &Connection) -> Result<(), StorageError> {
    let version = pragma_i32(conn, "user_version")?;
    if version > LATEST_SCHEMA_VERSION {
        return Err(StorageError::Validation(format!(
            "Commander database version {version} is newer than this runtime."
        )));
    }
    let user_tables: i64 = conn.query_row(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get(0),
    )?;
    if version == 0 && user_tables != 0 {
        return Err(StorageError::Validation(
            "Refusing to initialize an unrecognized SQLite database as Commander.".to_owned(),
        ));
    }
    if version > 0 {
        let application_id = pragma_i32(conn, "application_id")?;
        let marker: Option<String> = if table_exists(conn, "commander_meta")? {
            conn.query_row(
                "SELECT value FROM commander_meta WHERE key = 'schema'",
                [],
                |row| row.get(0),
            )
            .optional()?
        } else {
            None
        };
        if application_id != APPLICATION_ID || marker.as_deref() != Some("commander") {
            return Err(StorageError::Validation(
                "Commander database identity check failed.".to_owned(),
            ));
        }
    }
    if version == LATEST_SCHEMA_VERSION {
        ensure_credential_safe_history(conn)?;
        return Ok(());
    }
    transaction(conn, |tx| -> Result<(), StorageError> {
        for target_version in 1..=LATEST_SCHEMA_VERSION {
            let current_version = pragma_i32(tx, "user_version")?;
            if target_version <= current_version {
                continue;
            }
            apply_migration(tx, target_version)?;
            tx.execute_batch(&format!("PRAGMA user_version = {target_version}"))?;
        }
        ensure_credential_safe_history(tx)?;
        tx.execute_batch(&format!("PRAGMA application_id = {APPLICATION_ID}"))?;
        Ok(())
    })
}

pub fn open_store_at(database_path: &Path) -> Result<Connection, StorageError> {
    if let Some(parent) = database_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(database_path)?;
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
    migrate(&conn)?;
    assert_commander_database(&conn)?;
    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;")?;
    Ok(conn)
}

pub fn open_store(home: Option<&str>) -> Result<Connection, StorageError> {
    let path = commander_database_path(home);
    open_store_at(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_fresh_schema_18_and_supports_fts_and_nested_transactions() {
        let dir = tempfile::tempdir().unwrap();
        let conn = open_store(Some(&dir.path().to_string_lossy())).unwrap();

        assert_eq!(pragma_i32(&conn, "application_id").unwrap(), APPLICATION_ID);
        assert_eq!(
            pragma_i32(&conn, "user_version").unwrap(),
            LATEST_SCHEMA_VERSION
        );
        let journal: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(journal.to_ascii_lowercase(), "wal");

        transaction(&conn, |tx| -> Result<(), StorageError> {
            tx.execute(
                "INSERT INTO projects(id, root_path, name, created_at, updated_at) VALUES ('p1', '/tmp/p1', 'Demo', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )?;
            tx.execute(
                "INSERT INTO tasks(id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Task', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )?;
            let inner: Result<(), StorageError> = transaction(tx, |inner_tx| {
                inner_tx.execute(
                    "INSERT INTO messages(id, task_id, ordinal, role, content, created_at) VALUES ('m-abort', 't1', 1, 'user', 'rolled back text', '2026-01-01T00:00:00Z')",
                    [],
                )?;
                Err(StorageError::Validation("abort inner".to_owned()))
            });
            assert!(inner.is_err());

            tx.execute(
                "INSERT INTO messages(id, task_id, ordinal, role, content, created_at) VALUES ('m-keep', 't1', 1, 'user', 'searchable phoenix needle', '2026-01-01T00:00:00Z')",
                [],
            )?;
            Ok(())
        })
        .unwrap();

        let hits: i64 = conn
            .query_row(
                "SELECT count(*) FROM history_fts WHERE history_fts MATCH 'phoenix'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);

        let rolled_back: i64 = conn
            .query_row(
                "SELECT count(*) FROM messages WHERE id = 'm-abort'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(rolled_back, 0);
    }

    #[test]
    fn upgrades_from_schema_8_to_18_and_sanitizes_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = commander_database_path(Some(&dir.path().to_string_lossy()));
        std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            for v in 1..=8 {
                apply_migration(&conn, v).unwrap();
                conn.execute_batch(&format!("PRAGMA user_version = {v}"))
                    .unwrap();
            }
            conn.execute_batch(&format!("PRAGMA application_id = {APPLICATION_ID}"))
                .unwrap();
            conn.execute(
                "INSERT INTO projects(id, root_path, name, created_at, updated_at) VALUES ('p1', '/tmp/p1', 'Bearer leaked_secret_token', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tasks(id, project_id, title, created_at, updated_at) VALUES ('t1', 'p1', 'Task', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute("UPDATE tasks SET permission_profile='workspace-write'", [])
                .unwrap();
            conn.execute(
                "INSERT INTO events(project_id, task_id, sequence, kind, payload_json, payload_blob, created_at) VALUES ('p1', 't1', 1, 'test', '{\"apiKey\":\"dropme\",\"inputTokens\":12}', X'deadbeef', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
        }

        let upgraded = open_store(Some(&dir.path().to_string_lossy())).unwrap();
        assert_eq!(
            pragma_i32(&upgraded, "user_version").unwrap(),
            LATEST_SCHEMA_VERSION
        );
        assert!(columns_for(&upgraded, "tasks").unwrap().contains("unread"));
        assert!(columns_for(&upgraded, "projects")
            .unwrap()
            .contains("github_repo"));
        assert!(table_exists(&upgraded, "workflows").unwrap());
        let profile = |sql: &str| upgraded.query_row(sql, [], |r| r.get::<_, String>(0));
        let kept = profile("SELECT permission_profile FROM tasks").unwrap();
        assert_eq!(kept, "workspace-write");
        let set = "UPDATE tasks SET permission_profile=";
        assert!(profile(&format!("{set}'auto' RETURNING permission_profile")).is_ok());
        assert!(profile(&format!("{set}'full' RETURNING permission_profile")).is_err());

        let name: String = upgraded
            .query_row("SELECT name FROM projects WHERE id = 'p1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(name, "[redacted]");

        let (payload, blob): (String, Option<Vec<u8>>) = upgraded
            .query_row(
                "SELECT payload_json, payload_blob FROM events WHERE task_id = 't1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(!payload.contains("dropme"));
        assert!(payload.contains("\"inputTokens\":12"));
        assert!(blob.is_none());
    }

    #[test]
    fn rejects_unrecognized_sqlite_database() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = commander_database_path(Some(&dir.path().to_string_lossy()));
        std::fs::create_dir_all(db_path.parent().unwrap()).unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("CREATE TABLE random_stuff(id INTEGER PRIMARY KEY);")
                .unwrap();
        }
        let err = open_store(Some(&dir.path().to_string_lossy())).unwrap_err();
        assert!(err.to_string().contains("unrecognized SQLite database"));
    }
}
