use super::{assert_commander_database, columns_for, table_exists, transaction, StorageError};
use crate::credentials::{
    redact_provider_credentials, sanitize_historical_text, sanitize_json_object, sanitize_json_text,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

const MIN_SUPPORTED_LEGACY_VERSION: i64 = 141;
const MAX_SUPPORTED_LEGACY_VERSION: i64 = 147;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportCounts {
    pub projects: usize,
    pub tasks: usize,
    pub turns: usize,
    pub messages: usize,
    pub events: usize,
    pub sessions: usize,
    pub summaries: usize,
    pub handoffs: usize,
    pub usage: usize,
}

fn now_iso8601() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn hash_file(path: &Path) -> Result<String, StorageError> {
    let mut hasher = Sha256::new();
    let wal_path = PathBuf::from(format!("{}-wal", path.to_string_lossy()));
    let mut buf = vec![0u8; 1024 * 1024];
    for (tag, file_path) in [
        (b"database\0".as_slice(), path),
        (b"wal\0".as_slice(), wal_path.as_path()),
    ] {
        hasher.update(tag);
        if !file_path.exists() {
            hasher.update(b"missing\0");
            continue;
        }
        let mut file = File::open(file_path)?;
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
    }
    Ok(hex::encode(hasher.finalize()))
}

fn source_version(conn: &Connection) -> Result<i64, StorageError> {
    if !table_exists(conn, "effect_sql_migrations")? {
        return Err(StorageError::Validation(
            "Legacy database has no supported migration tracker.".to_owned(),
        ));
    }
    let version: i64 = conn.query_row(
        "SELECT COALESCE(max(migration_id), 0) FROM effect_sql_migrations",
        [],
        |row| row.get(0),
    )?;
    if !(MIN_SUPPORTED_LEGACY_VERSION..=MAX_SUPPORTED_LEGACY_VERSION).contains(&version) {
        return Err(StorageError::Validation(format!(
            "Legacy database version {version} is not supported; expected {MIN_SUPPORTED_LEGACY_VERSION} through {MAX_SUPPORTED_LEGACY_VERSION}."
        )));
    }
    Ok(version)
}

fn assert_legacy_schema(source: &Connection) -> Result<(), StorageError> {
    let required: &[(&str, &[&str])] = &[
        (
            "projection_projects",
            &[
                "project_id",
                "title",
                "workspace_root",
                "created_at",
                "updated_at",
            ],
        ),
        (
            "projection_threads",
            &[
                "thread_id",
                "project_id",
                "title",
                "created_at",
                "updated_at",
            ],
        ),
        (
            "projection_thread_messages",
            &["message_id", "thread_id", "role", "text", "created_at"],
        ),
        (
            "projection_turns",
            &[
                "row_id",
                "thread_id",
                "state",
                "requested_at",
                "started_at",
                "completed_at",
            ],
        ),
        (
            "orchestration_events",
            &[
                "sequence",
                "event_id",
                "aggregate_kind",
                "stream_id",
                "event_type",
                "occurred_at",
                "payload_json",
            ],
        ),
    ];

    for (table, cols) in required {
        if !table_exists(source, table)? {
            return Err(StorageError::Validation(format!(
                "Legacy database is missing {table}."
            )));
        }
        let actual = columns_for(source, table)?;
        if cols.iter().any(|c| !actual.contains(*c)) {
            return Err(StorageError::Validation(format!(
                "Legacy database has an unsupported {table} schema."
            )));
        }
    }
    Ok(())
}

fn assert_legacy_healthy(source: &Connection) -> Result<(), StorageError> {
    let integrity: String = source.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(StorageError::Validation(
            "Legacy database integrity check failed.".to_owned(),
        ));
    }
    let mut fk_stmt = source.prepare("PRAGMA foreign_key_check")?;
    let mut fk_rows = fk_stmt.query([])?;
    if fk_rows.next()?.is_some() {
        return Err(StorageError::Validation(
            "Legacy database has foreign key violations.".to_owned(),
        ));
    }
    Ok(())
}

fn legacy_id(kind: &str, owner_id: &str, source_id: &str) -> Result<String, StorageError> {
    let tuple = serde_json::to_string(&[owner_id, source_id])?;
    let encoded = URL_SAFE_NO_PAD.encode(tuple.as_bytes());
    Ok(format!("legacy:{kind}:{encoded}"))
}

fn optional_column(cols: &HashSet<String>, column: &str, alias: &str) -> String {
    if cols.contains(column) {
        format!("{column} AS {alias}")
    } else {
        format!("NULL AS {alias}")
    }
}

fn row_string(row: &Row<'_>, idx: usize, key: &str) -> Result<String, StorageError> {
    match row.get::<_, SqlValue>(idx)? {
        SqlValue::Text(s) => Ok(s),
        _ => Err(StorageError::Validation(format!(
            "Legacy record has invalid {key}."
        ))),
    }
}

fn row_opt_string(row: &Row<'_>, idx: usize, key: &str) -> Result<Option<String>, StorageError> {
    match row.get::<_, SqlValue>(idx)? {
        SqlValue::Null => Ok(None),
        SqlValue::Text(s) => Ok(Some(s)),
        _ => Err(StorageError::Validation(format!(
            "Legacy record has invalid {key}."
        ))),
    }
}

fn row_i64(row: &Row<'_>, idx: usize, key: &str) -> Result<i64, StorageError> {
    match row.get::<_, SqlValue>(idx)? {
        SqlValue::Integer(n) => Ok(n),
        _ => Err(StorageError::Validation(format!(
            "Legacy record has invalid {key}."
        ))),
    }
}

fn row_opt_i64(row: &Row<'_>, idx: usize, key: &str) -> Result<Option<i64>, StorageError> {
    match row.get::<_, SqlValue>(idx)? {
        SqlValue::Null => Ok(None),
        SqlValue::Integer(n) => Ok(Some(n)),
        _ => Err(StorageError::Validation(format!(
            "Legacy record has invalid {key}."
        ))),
    }
}

fn blob_to_utf8(value: SqlValue) -> Result<String, StorageError> {
    match value {
        SqlValue::Blob(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        SqlValue::Text(s) => Ok(s),
        _ => Err(StorageError::Validation(
            "Legacy message text is not UTF-8 data.".to_owned(),
        )),
    }
}

fn decode_json_string_utf16(raw: &str, out: &mut Vec<u16>) -> Result<(), StorageError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'"' || bytes[bytes.len() - 1] != b'"' {
        return Err(StorageError::Validation(
            "Legacy encoded message text is not a JSON string.".to_owned(),
        ));
    }
    let inner = &trimmed[1..trimmed.len() - 1];
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            let Some(esc) = chars.next() else {
                return Err(StorageError::Validation(
                    "Legacy encoded message text is not a JSON string.".to_owned(),
                ));
            };
            match esc {
                '"' => out.push(b'"' as u16),
                '\\' => out.push(b'\\' as u16),
                '/' => out.push(b'/' as u16),
                'b' => out.push(0x0008),
                'f' => out.push(0x000C),
                'n' => out.push(b'\n' as u16),
                'r' => out.push(b'\r' as u16),
                't' => out.push(b'\t' as u16),
                'u' => {
                    let mut hex_str = String::with_capacity(4);
                    for _ in 0..4 {
                        let Some(h) = chars.next() else {
                            return Err(StorageError::Validation(
                                "Legacy encoded message text is not a JSON string.".to_owned(),
                            ));
                        };
                        hex_str.push(h);
                    }
                    let unit = u16::from_str_radix(&hex_str, 16).map_err(|_| {
                        StorageError::Validation(
                            "Legacy encoded message text is not a JSON string.".to_owned(),
                        )
                    })?;
                    out.push(unit);
                }
                _ => {
                    return Err(StorageError::Validation(
                        "Legacy encoded message text is not a JSON string.".to_owned(),
                    ));
                }
            }
        } else if ch == '"' || (ch as u32) < 0x20 {
            return Err(StorageError::Validation(
                "Legacy encoded message text is not a JSON string.".to_owned(),
            ));
        } else {
            let mut buf = [0u16; 2];
            out.extend_from_slice(ch.encode_utf16(&mut buf));
        }
    }
    Ok(())
}

fn assemble_message_text(
    source: &Connection,
    task_id: &str,
    message_id: &str,
    text_bytes: SqlValue,
    text_json_bytes: SqlValue,
    has_chunks_table: bool,
) -> Result<String, StorageError> {
    let mut utf16 = Vec::new();
    if matches!(text_json_bytes, SqlValue::Null) {
        let base = blob_to_utf8(text_bytes)?;
        utf16.extend(base.encode_utf16());
    } else {
        let raw_json = blob_to_utf8(text_json_bytes)?;
        decode_json_string_utf16(&raw_json, &mut utf16)?;
    }

    if has_chunks_table {
        let mut stmt = source.prepare(
            "SELECT CAST(text_json AS BLOB) FROM message_text_chunks
             WHERE thread_id = ?1 AND message_id = ?2 ORDER BY event_sequence",
        )?;
        let mut rows = stmt.query(params![task_id, message_id])?;
        while let Some(row) = rows.next()? {
            let chunk_val: SqlValue = row.get(0)?;
            let raw_chunk = blob_to_utf8(chunk_val)?;
            decode_json_string_utf16(&raw_chunk, &mut utf16)?;
        }
    }

    Ok(String::from_utf16_lossy(&utf16))
}

fn legacy_message_text(
    source: &Connection,
    task_id: &str,
    message_id: &str,
    has_text_json: bool,
    has_chunks_table: bool,
) -> Result<String, StorageError> {
    let text_json_col = if has_text_json {
        "CAST(text_json AS BLOB)"
    } else {
        "NULL"
    };
    let sql = format!(
        "SELECT CAST(text AS BLOB), {text_json_col}
         FROM projection_thread_messages WHERE thread_id = ?1 AND message_id = ?2"
    );
    let found: Option<(SqlValue, SqlValue)> = source
        .query_row(&sql, params![task_id, message_id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    let Some((text_bytes, text_json_bytes)) = found else {
        return Ok(String::new());
    };
    assemble_message_text(
        source,
        task_id,
        message_id,
        text_bytes,
        text_json_bytes,
        has_chunks_table,
    )
}

fn safe_historical_reference(val: Option<&str>) -> Option<String> {
    let s = val?;
    if redact_provider_credentials(s) != s {
        return None;
    }
    Some(s.to_owned())
}

fn safe_resume_cursor(text: Option<&str>) -> Option<Map<String, Value>> {
    let raw = text?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let obj = parsed.as_object()?;
    let mut cursor = Map::new();
    for key in ["threadId", "sessionId"] {
        if let Some(native_id) = obj
            .get(key)
            .and_then(Value::as_str)
            .and_then(|s| safe_historical_reference(Some(s)))
        {
            if !native_id.is_empty() {
                cursor.insert(key.to_owned(), Value::String(native_id));
            }
        }
    }
    (!cursor.is_empty()).then_some(cursor)
}

fn next_event_sequence(sequences: &mut HashMap<String, i64>, task_id: &str) -> i64 {
    let entry = sequences.entry(task_id.to_owned()).or_insert(0);
    *entry += 1;
    *entry
}

fn read_native_payload(
    source: &Connection,
    payload_id: &str,
    expected_byte_length: i64,
    expected_chunk_count: i64,
    expected_hash: &str,
) -> Result<Vec<u8>, StorageError> {
    let mut out = Vec::new();
    let mut total_hasher = Sha256::new();
    let mut expected_offset: i64 = 0;
    let mut expected_index: i64 = 0;

    let mut stmt = source.prepare(
        "SELECT chunk_index, byte_offset, byte_length, sha256, bytes
         FROM durable_payload_chunks WHERE payload_id = ?1 ORDER BY chunk_index",
    )?;
    let mut rows = stmt.query(params![payload_id])?;
    while let Some(row) = rows.next()? {
        let chunk_index = row_i64(row, 0, "chunk_index")?;
        let byte_offset = row_i64(row, 1, "byte_offset")?;
        let byte_length = row_i64(row, 2, "byte_length")?;
        let chunk_sha = row_string(row, 3, "sha256")?;
        let bytes = match row.get::<_, SqlValue>(4)? {
            SqlValue::Blob(b) => b,
            _ => {
                return Err(StorageError::Validation(format!(
                    "Native payload {payload_id} has invalid bytes."
                )));
            }
        };
        let actual_sha = hex::encode(Sha256::digest(&bytes));
        if chunk_index != expected_index
            || byte_offset != expected_offset
            || byte_length != bytes.len() as i64
            || actual_sha != chunk_sha
        {
            return Err(StorageError::Validation(format!(
                "Native payload {payload_id} has invalid chunk coverage."
            )));
        }
        total_hasher.update(&bytes);
        out.extend_from_slice(&bytes);
        expected_offset += bytes.len() as i64;
        expected_index += 1;
    }

    let total_hash = hex::encode(total_hasher.finalize());
    if expected_index != expected_chunk_count
        || expected_offset != expected_byte_length
        || total_hash != expected_hash
    {
        return Err(StorageError::Validation(format!(
            "Native payload {payload_id} is incomplete or has a checksum mismatch."
        )));
    }
    Ok(out)
}

fn decode_native_archive_text(payload: Option<&[u8]>, encoding: Option<&str>) -> Option<String> {
    let bytes = payload?;
    let enc = encoding?.to_ascii_lowercase();
    if !matches!(enc.as_str(), "utf8" | "utf8-text" | "utf8-json") {
        return None;
    }
    let decoded = std::str::from_utf8(bytes).ok()?;
    sanitize_historical_text(decoded).ok()
}

#[allow(clippy::too_many_arguments)]
fn insert_legacy_event(
    db: &Connection,
    task_id: &str,
    sequence: i64,
    kind: &str,
    payload_json: &str,
    created_at: &str,
    history_layer: &str,
    source_kind: &str,
    source_id: &str,
    source_sequence: Option<&str>,
    turn_id: Option<&str>,
) -> Result<(), rusqlite::Error> {
    db.execute(
        "INSERT INTO events(task_id, turn_id, sequence, kind, payload_json, payload_blob, created_at,
          history_layer, source_kind, source_id, source_sequence)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?7, ?8, ?9, ?10)",
        params![
            task_id,
            turn_id,
            sequence,
            kind,
            payload_json,
            created_at,
            history_layer,
            source_kind,
            source_id,
            source_sequence,
        ],
    )?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn insert_legacy_project_event(
    db: &Connection,
    project_id: &str,
    sequence: i64,
    kind: &str,
    payload_json: &str,
    created_at: &str,
    source_kind: &str,
    source_id: &str,
    source_sequence: Option<&str>,
) -> Result<(), rusqlite::Error> {
    db.execute(
        "INSERT INTO events(project_id, sequence, kind, payload_json, created_at, history_layer, source_kind, source_id, source_sequence)
         VALUES (?1, ?2, ?3, ?4, ?5, 'orchestration', ?6, ?7, ?8)",
        params![
            project_id,
            sequence,
            kind,
            payload_json,
            created_at,
            source_kind,
            source_id,
            source_sequence,
        ],
    )?;
    Ok(())
}

struct LegacyThreadSession {
    provider: String,
    native_id: String,
    metadata: String,
    at: String,
}

pub fn import_legacy(db: &Connection, source_path: &Path) -> Result<ImportCounts, StorageError> {
    assert_commander_database(db)?;
    let absolute_source = std::fs::canonicalize(source_path)?;

    let mut db_list = db.prepare("PRAGMA database_list")?;
    let mut list_rows = db_list.query([])?;
    while let Some(row) = list_rows.next()? {
        let name: String = row.get(1)?;
        let file: String = row.get(2)?;
        if name == "main" && !file.is_empty() {
            let target_canon =
                std::fs::canonicalize(&file).unwrap_or_else(|_| PathBuf::from(&file));
            if target_canon == absolute_source {
                return Err(StorageError::Validation(
                    "Legacy import source and Commander target must be different files.".to_owned(),
                ));
            }
        }
    }

    let digest = hash_file(&absolute_source)?;
    let known: Option<String> = db
        .query_row(
            "SELECT counts_json FROM legacy_imports WHERE source_digest = ?1",
            params![&digest],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(counts_json) = known {
        let parsed: ImportCounts = serde_json::from_str(&counts_json).map_err(|_| {
            StorageError::Validation("Stored import receipt is invalid.".to_owned())
        })?;
        return Ok(parsed);
    }

    let legacy = Connection::open_with_flags(&absolute_source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    legacy.execute_batch("PRAGMA query_only = ON; BEGIN;")?;

    let result = import_legacy_inner(db, &legacy, &absolute_source, &digest);
    let _ = legacy.execute_batch("ROLLBACK;");
    result
}

fn import_legacy_inner(
    db: &Connection,
    legacy: &Connection,
    absolute_source: &Path,
    digest: &str,
) -> Result<ImportCounts, StorageError> {
    let version = source_version(legacy)?;
    assert_legacy_schema(legacy)?;
    assert_legacy_healthy(legacy)?;

    let mut counts = ImportCounts::default();
    let now = now_iso8601();

    transaction(db, |tx| -> Result<(), StorageError> {
        let mut project_ids = HashSet::<String>::new();
        let mut task_projects = HashMap::<String, String>::new();
        let mut task_event_sequences = HashMap::<String, i64>::new();
        let mut project_event_sequences = HashMap::<String, i64>::new();
        let mut turn_ids = HashMap::<String, HashMap<String, String>>::new();
        let mut delivery_turns_by_event_seq = HashMap::<i64, String>::new();

        // 1. Projects
        let project_cols = columns_for(legacy, "projection_projects")?;
        let project_where = if project_cols.contains("deleted_at") {
            "WHERE deleted_at IS NULL"
        } else {
            ""
        };
        {
            let mut stmt = legacy.prepare(&format!(
                "SELECT project_id, title, workspace_root, created_at, updated_at
                 FROM projection_projects {project_where} ORDER BY project_id"
            ))?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id = row_string(row, 0, "project_id")?;
                let title = sanitize_historical_text(&row_string(row, 1, "title")?)?;
                let workspace_root = row_string(row, 2, "workspace_root")?;
                let created_at = row_string(row, 3, "created_at")?;
                let updated_at = row_string(row, 4, "updated_at")?;
                tx.execute(
                    "INSERT INTO projects(id, root_path, name, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![id, workspace_root, title, created_at, updated_at],
                )?;
                project_ids.insert(id.clone());
                project_event_sequences.insert(id, 0);
                counts.projects += 1;
            }
        }

        // 2. Thread sessions & runtime sessions
        let mut thread_sessions = HashMap::<String, LegacyThreadSession>::new();
        if table_exists(legacy, "projection_thread_sessions")? {
            let cols = columns_for(legacy, "projection_thread_sessions")?;
            let sql = format!(
                "SELECT thread_id, provider_name, {}, {}, updated_at, {}, {}, {}
                 FROM projection_thread_sessions WHERE provider_name IS NOT NULL
                 ORDER BY thread_id",
                optional_column(&cols, "provider_session_id", "provider_session_id"),
                optional_column(&cols, "provider_thread_id", "provider_thread_id"),
                optional_column(&cols, "runtime_mode", "runtime_mode"),
                optional_column(&cols, "last_activity_at", "last_activity_at"),
                optional_column(&cols, "provider_instance_id", "provider_instance_id"),
            );
            let mut stmt = legacy.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let task_id = row_string(row, 0, "thread_id")?;
                let provider = row_string(row, 1, "provider_name")?;
                let session_id = row_opt_string(row, 2, "provider_session_id")?;
                let thread_id = row_opt_string(row, 3, "provider_thread_id")?;
                let native_id = safe_historical_reference(session_id.as_deref())
                    .or_else(|| safe_historical_reference(thread_id.as_deref()));
                let Some(native_id) = native_id else {
                    continue;
                };
                let at = row_string(row, 4, "updated_at")?;
                let runtime_mode = row_opt_string(row, 5, "runtime_mode")?;
                let last_activity_at = row_opt_string(row, 6, "last_activity_at")?;
                let provider_instance_id = row_opt_string(row, 7, "provider_instance_id")?;
                let meta_obj = sanitize_json_object(&json!({
                    "providerThreadId": thread_id,
                    "runtimeMode": runtime_mode,
                    "lastActivityAt": last_activity_at,
                    "providerInstanceId": provider_instance_id,
                }))?;
                thread_sessions.insert(
                    task_id,
                    LegacyThreadSession {
                        provider,
                        native_id,
                        metadata: serde_json::to_string(&meta_obj)?,
                        at,
                    },
                );
            }
        }

        let mut runtime_sessions = HashMap::<String, LegacyThreadSession>::new();
        if table_exists(legacy, "provider_session_runtime")? {
            let cols = columns_for(legacy, "provider_session_runtime")?;
            let sql = format!(
                "SELECT thread_id, provider_name, adapter_key, status, last_seen_at, {}, {}, {}, {}
                 FROM provider_session_runtime ORDER BY thread_id",
                optional_column(&cols, "resume_cursor_json", "resume_cursor_json"),
                optional_column(&cols, "runtime_mode", "runtime_mode"),
                optional_column(&cols, "lifecycle_generation", "lifecycle_generation"),
                optional_column(&cols, "provider_instance_id", "provider_instance_id"),
            );
            let mut stmt = legacy.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let task_id = row_string(row, 0, "thread_id")?;
                let provider = row_string(row, 1, "provider_name")?;
                let adapter = row_string(row, 2, "adapter_key")?;
                let status = row_string(row, 3, "status")?;
                let at = row_string(row, 4, "last_seen_at")?;
                let cursor_raw = row_opt_string(row, 5, "resume_cursor_json")?;
                let cursor = safe_resume_cursor(cursor_raw.as_deref());
                let native_id = cursor
                    .as_ref()
                    .and_then(|c| c.get("threadId").or_else(|| c.get("sessionId")))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| thread_sessions.get(&task_id).map(|s| s.native_id.clone()));
                let Some(native_id) = native_id else {
                    continue;
                };
                let runtime_mode = row_opt_string(row, 6, "runtime_mode")?;
                let lifecycle_generation = row_opt_string(row, 7, "lifecycle_generation")?;
                let provider_instance_id = row_opt_string(row, 8, "provider_instance_id")?;
                let meta_obj = sanitize_json_object(&json!({
                    "adapterKey": adapter,
                    "status": status,
                    "runtimeMode": runtime_mode,
                    "lifecycleGeneration": lifecycle_generation,
                    "providerInstanceId": provider_instance_id,
                    "resumeCursor": cursor,
                }))?;
                runtime_sessions.insert(
                    task_id,
                    LegacyThreadSession {
                        provider,
                        native_id,
                        metadata: serde_json::to_string(&meta_obj)?,
                        at,
                    },
                );
            }
        }

        // 3. Threads -> Tasks + Sessions
        let thread_cols = columns_for(legacy, "projection_threads")?;
        let thread_deleted = if thread_cols.contains("deleted_at") {
            "AND deleted_at IS NULL"
        } else {
            ""
        };
        {
            let sql = format!(
                "SELECT thread_id, project_id, title, created_at, updated_at, {}, {}, {}, {}, {}
                 FROM projection_threads WHERE 1=1 {thread_deleted} ORDER BY project_id, created_at, thread_id",
                optional_column(&thread_cols, "goal", "goal"),
                optional_column(&thread_cols, "settled_at", "settled_at"),
                optional_column(&thread_cols, "goal_paused_at", "goal_paused_at"),
                optional_column(&thread_cols, "goal_started_at", "goal_started_at"),
                optional_column(&thread_cols, "archived_at", "archived_at"),
            );
            let mut stmt = legacy.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id = row_string(row, 0, "thread_id")?;
                let project_id = row_string(row, 1, "project_id")?;
                if !project_ids.contains(&project_id) {
                    continue;
                }
                let title = sanitize_historical_text(&row_string(row, 2, "title")?)?;
                let created_at = row_string(row, 3, "created_at")?;
                let updated_at = row_string(row, 4, "updated_at")?;
                let goal = sanitize_historical_text(
                    row_opt_string(row, 5, "goal")?.as_deref().unwrap_or(""),
                )?;
                let settled_at = row_opt_string(row, 6, "settled_at")?;
                let paused_at = row_opt_string(row, 7, "goal_paused_at")?
                    .or(row_opt_string(row, 8, "goal_started_at")?)
                    .or(row_opt_string(row, 9, "archived_at")?);
                let status = if settled_at.is_some() {
                    "completed"
                } else if paused_at.is_some() {
                    "paused"
                } else {
                    "open"
                };

                tx.execute(
                    "INSERT INTO tasks(id, project_id, title, objective, status, created_at, updated_at, completed_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![id, project_id, title, goal, status, created_at, updated_at, settled_at],
                )?;
                task_projects.insert(id.clone(), project_id.clone());
                task_event_sequences.insert(id.clone(), 0);
                turn_ids.insert(id.clone(), HashMap::new());
                counts.tasks += 1;

                if let Some(session) = thread_sessions.get(&id) {
                    let sid = legacy_id("session", &id, &session.native_id)?;
                    tx.execute(
                        "INSERT INTO provider_sessions(id, provider, native_session_id, project_id, task_id, metadata_json,
                          provenance, historical_only, first_seen_at, last_seen_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'imported', 1, ?7, ?8)",
                        params![
                            sid,
                            session.provider,
                            session.native_id,
                            project_id,
                            id,
                            session.metadata,
                            session.at,
                            session.at,
                        ],
                    )?;
                    counts.sessions += 1;
                }
                if let Some(runtime_session) = runtime_sessions.get(&id) {
                    let sid = legacy_id("runtime-session", &id, &runtime_session.native_id)?;
                    tx.execute(
                        "INSERT INTO provider_sessions(id, provider, native_session_id, project_id, task_id, metadata_json,
                          provenance, historical_only, first_seen_at, last_seen_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'imported', 1, ?7, ?8)",
                        params![
                            sid,
                            runtime_session.provider,
                            runtime_session.native_id,
                            project_id,
                            id,
                            runtime_session.metadata,
                            runtime_session.at,
                            runtime_session.at,
                        ],
                    )?;
                    counts.sessions += 1;
                }
            }
        }

        // 4. Turns
        let turn_cols = columns_for(legacy, "projection_turns")?;
        let msg_cols = columns_for(legacy, "projection_thread_messages")?;
        let has_text_json = msg_cols.contains("text_json");
        let has_chunks_table = table_exists(legacy, "message_text_chunks")?;
        {
            let sql = format!(
                "SELECT row_id, thread_id, {}, {}, {}, state, requested_at, started_at, completed_at
                 FROM projection_turns ORDER BY thread_id, row_id",
                optional_column(&turn_cols, "turn_id", "turn_id"),
                optional_column(&turn_cols, "pending_message_id", "pending_message_id"),
                optional_column(&turn_cols, "assistant_message_id", "assistant_message_id"),
            );
            let mut stmt = legacy.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let task_id = row_string(row, 1, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let row_id = row_i64(row, 0, "row_id")?;
                let legacy_turn_id = row_opt_string(row, 2, "turn_id")?;
                let pending_message_id = row_opt_string(row, 3, "pending_message_id")?;
                let assistant_message_id = row_opt_string(row, 4, "assistant_message_id")?;
                let state = row_string(row, 5, "state")?.to_ascii_lowercase();
                let requested_at = row_opt_string(row, 6, "requested_at")?;
                let started_at = row_opt_string(row, 7, "started_at")?;
                let completed_at = row_opt_string(row, 8, "completed_at")?;

                let source_turn_id = legacy_turn_id
                    .clone()
                    .unwrap_or_else(|| format!("row-{row_id}"));
                let turn_id = legacy_id("turn", &task_id, &source_turn_id)?;
                let task_turn_map = turn_ids.get_mut(&task_id).expect("task turn map exists");
                let ordinal = (task_turn_map.len() + 1) as i64;
                let dispatch_text = match pending_message_id.as_deref() {
                    Some(msg_id) => sanitize_historical_text(&legacy_message_text(
                        legacy,
                        &task_id,
                        msg_id,
                        has_text_json,
                        has_chunks_table,
                    )?)?,
                    None => String::new(),
                };
                let has_assistant =
                    turn_cols.contains("assistant_message_id") && assistant_message_id.is_some();

                let (delivery_state, outcome): (&str, Option<&str>) = match state.as_str() {
                    "complete" | "completed" | "succeeded" | "success" => {
                        ("delivered", Some("completed"))
                    }
                    "failed" | "error" => ("delivered", Some("failed")),
                    "cancelled" | "canceled" => ("delivered", Some("cancelled")),
                    "created" | "queued" | "not-started" => ("not-started", None),
                    _ if has_assistant => ("delivered", None),
                    _ => ("uncertain", Some("uncertain")),
                };

                let meta = serde_json::to_string(&json!({
                    "legacyTurnId": legacy_turn_id,
                    "legacyState": state,
                    "requestedAt": requested_at,
                    "imported": true,
                    "resumeAllowed": false,
                }))?;

                tx.execute(
                    "INSERT INTO turns(id, task_id, ordinal, provider, model, session_ref, dispatch_text,
                      delivery_state, outcome, started_at, finished_at, metadata_json)
                     VALUES (?1, ?2, ?3, 'unknown', NULL, NULL, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        turn_id,
                        task_id,
                        ordinal,
                        dispatch_text,
                        delivery_state,
                        outcome,
                        started_at,
                        completed_at,
                        meta,
                    ],
                )?;
                task_turn_map.insert(source_turn_id, turn_id.clone());
                if let Some(ltid) = legacy_turn_id {
                    task_turn_map.insert(ltid, turn_id);
                }
                counts.turns += 1;
            }
        }

        // 5. Unresolved deliveries -> uncertain turns
        if table_exists(legacy, "orchestration_event_deliveries")? {
            let reconciliations_exist = table_exists(legacy, "provider_delivery_reconciliations")?;
            let unresolved_sql = if reconciliations_exist {
                "SELECT delivery.thread_id, delivery.event_sequence, delivery.state, delivery.consumer_name
                 FROM orchestration_event_deliveries AS delivery
                 LEFT JOIN provider_delivery_reconciliations AS reconciliation
                   ON reconciliation.consumer_name = delivery.consumer_name
                  AND reconciliation.event_sequence = delivery.event_sequence
                 WHERE delivery.consumer_name = 'provider-command-reactor.v1'
                   AND delivery.state <> 'succeeded' AND reconciliation.reconciliation_id IS NULL
                 ORDER BY delivery.event_sequence"
            } else {
                "SELECT thread_id, event_sequence, state, consumer_name
                 FROM orchestration_event_deliveries
                 WHERE consumer_name = 'provider-command-reactor.v1' AND state <> 'succeeded'
                 ORDER BY event_sequence"
            };
            let mut stmt = legacy.prepare(unresolved_sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let task_id = row_string(row, 0, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let source_sequence = row_i64(row, 1, "event_sequence")?;
                let delivery_state_val = row_string(row, 2, "state")?;
                let consumer_name = row_string(row, 3, "consumer_name")?;

                let source_event: Option<(String, String)> = legacy
                    .query_row(
                        "SELECT event_id, payload_json FROM orchestration_events WHERE sequence = ?1 AND stream_id = ?2",
                        params![source_sequence, task_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                let Some((event_id, payload_json)) = source_event else {
                    return Err(StorageError::Validation(format!(
                        "Legacy delivery {source_sequence} has no source event."
                    )));
                };
                let parsed_payload: Value = serde_json::from_str(&payload_json)?;
                let legacy_turn_id = parsed_payload
                    .as_object()
                    .and_then(|o| o.get("turnId"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);

                let existing_turn_id = legacy_turn_id
                    .as_deref()
                    .and_then(|ltid| turn_ids.get(&task_id).and_then(|m| m.get(ltid)).cloned());

                let turn_id = if let Some(tid) = existing_turn_id {
                    tx.execute(
                        "UPDATE turns SET delivery_state = 'uncertain', outcome = 'uncertain',
                           metadata_json = json_set(metadata_json, '$.reconcileRequired', json('true'),
                             '$.sourceEventId', ?1, '$.sourceEventSequence', ?2, '$.legacyDeliveryState', ?3)
                         WHERE id = ?4",
                        params![event_id, source_sequence, delivery_state_val, tid],
                    )?;
                    tid
                } else {
                    let tid = legacy_id("uncertain-turn", &task_id, &event_id)?;
                    let task_turn_map = turn_ids.get_mut(&task_id).expect("task turn map exists");
                    let ordinal = (task_turn_map.len() + 1) as i64;
                    let meta = serde_json::to_string(&json!({
                        "imported": true,
                        "resumeAllowed": false,
                        "reconcileRequired": true,
                        "sourceEventId": event_id,
                        "sourceEventSequence": source_sequence,
                        "legacyDeliveryState": delivery_state_val,
                        "consumerName": consumer_name,
                    }))?;
                    tx.execute(
                        "INSERT INTO turns(id, task_id, ordinal, provider, dispatch_text, delivery_state, outcome, metadata_json)
                         VALUES (?1, ?2, ?3, 'unknown', '', 'uncertain', 'uncertain', ?4)",
                        params![tid, task_id, ordinal, meta],
                    )?;
                    task_turn_map.insert(format!("delivery:{source_sequence}"), tid.clone());
                    counts.turns += 1;
                    tid
                };
                delivery_turns_by_event_seq.insert(source_sequence, turn_id);
            }
        }

        // 6. Messages
        let mut message_ordinal = HashMap::<String, i64>::new();
        {
            let message_order = if msg_cols.contains("sequence") {
                "CASE WHEN sequence IS NULL THEN 1 ELSE 0 END, sequence, created_at, message_id"
            } else {
                "created_at, message_id"
            };
            let text_json_col = if has_text_json {
                "CAST(text_json AS BLOB) AS text_json_bytes"
            } else {
                "NULL AS text_json_bytes"
            };
            let sql = format!(
                "SELECT message_id, thread_id, {}, role, CAST(text AS BLOB) AS text_bytes,
                        {text_json_col}, created_at, {}
                 FROM projection_thread_messages
                 ORDER BY thread_id, {message_order}",
                optional_column(&msg_cols, "turn_id", "turn_id"),
                optional_column(&msg_cols, "sequence", "sequence"),
            );
            let mut stmt = legacy.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let source_id = row_string(row, 0, "message_id")?;
                let task_id = row_string(row, 1, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let source_turn_id = row_opt_string(row, 2, "turn_id")?;
                let role = row_string(row, 3, "role")?;
                let text_bytes: SqlValue = row.get(4)?;
                let text_json_bytes: SqlValue = row.get(5)?;
                let created_at = row_string(row, 6, "created_at")?;
                let source_sequence = row_opt_i64(row, 7, "sequence")?;

                let message_id = legacy_id("message", &task_id, &source_id)?;
                let turn_id = source_turn_id
                    .as_deref()
                    .and_then(|st| turn_ids.get(&task_id).and_then(|m| m.get(st)).cloned());
                let ordinal_entry = message_ordinal.entry(task_id.clone()).or_insert(0);
                *ordinal_entry += 1;
                let ordinal = *ordinal_entry;

                let assembled = assemble_message_text(
                    legacy,
                    &task_id,
                    &source_id,
                    text_bytes,
                    text_json_bytes,
                    has_chunks_table,
                )?;
                let content = sanitize_historical_text(&assembled)?;
                let source_seq_str = source_sequence.map(|n| n.to_string());

                tx.execute(
                    "INSERT INTO messages(id, task_id, turn_id, ordinal, role, content, created_at,
                      source_kind, source_id, source_sequence, metadata_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'vibeinator_projection', ?8, ?9, '{}')",
                    params![
                        message_id,
                        task_id,
                        turn_id,
                        ordinal,
                        role,
                        content,
                        created_at,
                        source_id,
                        source_seq_str,
                    ],
                )?;
                counts.messages += 1;
            }
        }

        // 7. Project orchestration events
        {
            let mut stmt = legacy.prepare(
                "SELECT sequence, event_id, stream_id, event_type, occurred_at, payload_json
                 FROM orchestration_events WHERE aggregate_kind = 'project' ORDER BY sequence",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let source_seq = row_i64(row, 0, "sequence")?;
                let event_id = row_string(row, 1, "event_id")?;
                let project_id = row_string(row, 2, "stream_id")?;
                if !project_ids.contains(&project_id) {
                    continue;
                }
                let event_type = row_string(row, 3, "event_type")?;
                let occurred_at = row_string(row, 4, "occurred_at")?;
                let payload = sanitize_json_text(Some(&row_string(row, 5, "payload_json")?))?;
                let seq = next_event_sequence(&mut project_event_sequences, &project_id);
                let source_seq_str = source_seq.to_string();
                insert_legacy_project_event(
                    tx,
                    &project_id,
                    seq,
                    &event_type,
                    &payload,
                    &occurred_at,
                    "vibeinator_orchestration",
                    &event_id,
                    Some(&source_seq_str),
                )?;
                counts.events += 1;
            }
        }

        // 8. Thread orchestration events
        {
            let mut stmt = legacy.prepare(
                "SELECT sequence, event_id, stream_id, event_type, occurred_at, payload_json
                 FROM orchestration_events WHERE aggregate_kind = 'thread' ORDER BY sequence",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let source_seq = row_i64(row, 0, "sequence")?;
                let event_id = row_string(row, 1, "event_id")?;
                let task_id = row_string(row, 2, "stream_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let event_type = row_string(row, 3, "event_type")?;
                let occurred_at = row_string(row, 4, "occurred_at")?;
                let payload = sanitize_json_text(Some(&row_string(row, 5, "payload_json")?))?;
                let parsed: Value = serde_json::from_str(&payload)?;
                let turn_id_candidate = parsed
                    .as_object()
                    .and_then(|o| o.get("turnId"))
                    .and_then(Value::as_str);
                let turn_id = turn_id_candidate
                    .and_then(|cand| turn_ids.get(&task_id).and_then(|m| m.get(cand)))
                    .or_else(|| delivery_turns_by_event_seq.get(&source_seq))
                    .map(String::as_str);

                let seq = next_event_sequence(&mut task_event_sequences, &task_id);
                let source_seq_str = source_seq.to_string();
                insert_legacy_event(
                    tx,
                    &task_id,
                    seq,
                    &event_type,
                    &payload,
                    &occurred_at,
                    "orchestration",
                    "vibeinator_orchestration",
                    &event_id,
                    Some(&source_seq_str),
                    turn_id,
                )?;
                counts.events += 1;
            }
        }

        // 9. Projection thread activities
        if table_exists(legacy, "projection_thread_activities")? {
            let act_cols = columns_for(legacy, "projection_thread_activities")?;
            let act_order = if act_cols.contains("sequence") {
                "thread_id, sequence, activity_id"
            } else {
                "thread_id, created_at, activity_id"
            };
            let sql = format!(
                "SELECT activity_id, thread_id, {}, tone, kind, summary, payload_json, created_at, {}
                 FROM projection_thread_activities ORDER BY {act_order}",
                optional_column(&act_cols, "turn_id", "turn_id"),
                optional_column(&act_cols, "sequence", "sequence"),
            );
            let mut stmt = legacy.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let activity_id = row_string(row, 0, "activity_id")?;
                let task_id = row_string(row, 1, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let source_turn_id = row_opt_string(row, 2, "turn_id")?;
                let tone = row_string(row, 3, "tone")?;
                let kind = row_string(row, 4, "kind")?;
                let summary = row_string(row, 5, "summary")?;
                let safe_payload_str =
                    sanitize_json_text(Some(&row_string(row, 6, "payload_json")?))?;
                let source_payload: Value = serde_json::from_str(&safe_payload_str)?;
                let created_at = row_string(row, 7, "created_at")?;
                let source_seq = row_opt_i64(row, 8, "sequence")?;
                let payload = serde_json::to_string(&json!({
                    "tone": tone,
                    "summary": summary,
                    "payload": source_payload,
                }))?;
                let turn_id = source_turn_id
                    .as_deref()
                    .and_then(|st| turn_ids.get(&task_id).and_then(|m| m.get(st)))
                    .map(String::as_str);
                let seq = next_event_sequence(&mut task_event_sequences, &task_id);
                let source_seq_str = source_seq.map(|n| n.to_string());
                insert_legacy_event(
                    tx,
                    &task_id,
                    seq,
                    &kind,
                    &payload,
                    &created_at,
                    "projected",
                    "vibeinator_projection_activity",
                    &activity_id,
                    source_seq_str.as_deref(),
                    turn_id,
                )?;
                counts.events += 1;
            }
        }

        // 10. Provider runtime events
        if table_exists(legacy, "provider_runtime_events")? {
            let mut stmt = legacy.prepare(
                "SELECT sequence, event_id, thread_id, turn_id, event_type, event_json, persisted_at
                 FROM provider_runtime_events ORDER BY sequence",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let source_seq = row_i64(row, 0, "sequence")?;
                let event_id = row_string(row, 1, "event_id")?;
                let task_id = row_string(row, 2, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let legacy_turn_id = row_opt_string(row, 3, "turn_id")?;
                let event_type = row_string(row, 4, "event_type")?;
                let payload = sanitize_json_text(Some(&row_string(row, 5, "event_json")?))?;
                let persisted_at = row_string(row, 6, "persisted_at")?;
                let turn_id = legacy_turn_id
                    .as_deref()
                    .and_then(|lt| turn_ids.get(&task_id).and_then(|m| m.get(lt)))
                    .map(String::as_str);
                let seq = next_event_sequence(&mut task_event_sequences, &task_id);
                let source_seq_str = source_seq.to_string();
                insert_legacy_event(
                    tx,
                    &task_id,
                    seq,
                    &event_type,
                    &payload,
                    &persisted_at,
                    "native",
                    "vibeinator_provider_runtime_event",
                    &event_id,
                    Some(&source_seq_str),
                    turn_id,
                )?;
                counts.events += 1;
            }
        }

        // 11. Native captures + durable payloads
        if table_exists(legacy, "native_captures")? && table_exists(legacy, "durable_payloads")? {
            let mut stmt = legacy.prepare(
                "SELECT capture.capture_id, capture.thread_id, capture.provider, capture.provider_instance_id,
                        capture.runtime_session_id, capture.lifecycle_generation, capture.ingress_ordinal,
                        capture.metadata_json, capture.payload_id, capture.committed_at,
                        payload.encoding, payload.byte_length, payload.chunk_count, payload.sha256
                 FROM native_captures AS capture
                 LEFT JOIN durable_payloads AS payload ON payload.payload_id = capture.payload_id
                 ORDER BY capture.capture_sequence",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let capture_id = row_string(row, 0, "capture_id")?;
                let task_id = row_string(row, 1, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let provider = row_string(row, 2, "provider")?;
                let provider_instance_id = row_string(row, 3, "provider_instance_id")?;
                let runtime_session_id = row_opt_string(row, 4, "runtime_session_id")?;
                let lifecycle_generation = row_string(row, 5, "lifecycle_generation")?;
                let ingress_ordinal = row_i64(row, 6, "ingress_ordinal")?;
                let metadata_str = sanitize_json_text(Some(&row_string(row, 7, "metadata_json")?))?;
                let payload_id = row_opt_string(row, 8, "payload_id")?;
                let committed_at = row_string(row, 9, "committed_at")?;
                let encoding = row_opt_string(row, 10, "encoding")?;
                let byte_length = row_opt_i64(row, 11, "byte_length")?;
                let chunk_count = row_opt_i64(row, 12, "chunk_count")?;
                let sha256 = row_opt_string(row, 13, "sha256")?;

                let blob = if let Some(pid) = payload_id.as_deref() {
                    let expected_bytes = byte_length.ok_or_else(|| {
                        StorageError::Validation(
                            "Legacy record has invalid byte_length.".to_owned(),
                        )
                    })?;
                    let expected_chunks = chunk_count.ok_or_else(|| {
                        StorageError::Validation(
                            "Legacy record has invalid chunk_count.".to_owned(),
                        )
                    })?;
                    let expected_sha = sha256.as_deref().ok_or_else(|| {
                        StorageError::Validation("Legacy record has invalid sha256.".to_owned())
                    })?;
                    Some(read_native_payload(
                        legacy,
                        pid,
                        expected_bytes,
                        expected_chunks,
                        expected_sha,
                    )?)
                } else {
                    None
                };

                let metadata_val: Value = serde_json::from_str(&metadata_str)?;
                let archive_text = decode_native_archive_text(blob.as_deref(), encoding.as_deref());
                let payload = serde_json::to_string(&json!({
                    "metadata": metadata_val,
                    "encoding": encoding,
                    "payloadId": payload_id,
                    "byteLength": byte_length,
                    "archiveText": archive_text,
                }))?;

                let seq = next_event_sequence(&mut task_event_sequences, &task_id);
                let ingress_str = ingress_ordinal.to_string();
                insert_legacy_event(
                    tx,
                    &task_id,
                    seq,
                    "provider-native-capture",
                    &payload,
                    &committed_at,
                    "native",
                    "vibeinator_native_capture",
                    &capture_id,
                    Some(&ingress_str),
                    None,
                )?;
                counts.events += 1;

                if let Some(session_id) = safe_historical_reference(runtime_session_id.as_deref()) {
                    let project_id = task_projects.get(&task_id).expect("task project exists");
                    let sid = legacy_id("capture-session", &task_id, &capture_id)?;
                    let meta = serde_json::to_string(&json!({
                        "providerInstanceId": provider_instance_id,
                        "lifecycleGeneration": lifecycle_generation,
                    }))?;
                    tx.execute(
                        "INSERT INTO provider_sessions(id, provider, native_session_id, project_id, task_id, metadata_json,
                          provenance, historical_only, first_seen_at, last_seen_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'imported', 1, ?7, ?8)",
                        params![
                            sid,
                            provider,
                            session_id,
                            project_id,
                            task_id,
                            meta,
                            committed_at,
                            committed_at,
                        ],
                    )?;
                    counts.sessions += 1;
                }
            }
        }

        // 12. Summaries & heads
        if table_exists(legacy, "summary_scopes")? && table_exists(legacy, "summary_revisions")? {
            {
                let mut stmt = legacy.prepare(
                    "SELECT revision_id, scope_key, epoch, revision, record_json
                     FROM summary_revisions ORDER BY sequence",
                )?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let revision_id = row_string(row, 0, "revision_id")?;
                    let epoch = row_i64(row, 2, "epoch")?;
                    let revision = row_i64(row, 3, "revision")?;
                    let record_json = row_string(row, 4, "record_json")?;
                    let parsed: Value = serde_json::from_str(&record_json)?;
                    let Some(record) = parsed.as_object() else {
                        continue;
                    };
                    let scope = record.get("scope").and_then(Value::as_object);
                    let project_id = scope
                        .and_then(|s| s.get("projectId"))
                        .and_then(Value::as_str);
                    let is_project = scope.and_then(|s| s.get("kind")).and_then(Value::as_str)
                        == Some("project");
                    let task_id = scope
                        .and_then(|s| s.get("threadId"))
                        .and_then(Value::as_str);

                    let Some(project_id) = project_id else {
                        continue;
                    };
                    if !project_ids.contains(project_id) {
                        continue;
                    }
                    if !is_project && task_id.is_none_or(|tid| !task_projects.contains_key(tid)) {
                        continue;
                    }
                    let scope_kind = if is_project { "project" } else { "task" };
                    let scope_id = if is_project {
                        project_id
                    } else {
                        task_id.expect("checked above")
                    };
                    let Some(text) = record.get("text").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(created_at) = record.get("createdAt").and_then(Value::as_str) else {
                        continue;
                    };
                    let source_event_seq = record
                        .get("processedThrough")
                        .and_then(Value::as_object)
                        .and_then(|w| w.get("orchestrationSequence"))
                        .and_then(Value::as_i64);
                    let safe_content = sanitize_historical_text(text)?;
                    let safe_meta = serde_json::to_string(&sanitize_json_object(&parsed)?)?;

                    tx.execute(
                        "INSERT INTO summaries(id, scope_kind, scope_id, epoch, revision, content, source_event_seq, metadata_json, created_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                        params![
                            revision_id,
                            scope_kind,
                            scope_id,
                            epoch,
                            revision,
                            safe_content,
                            source_event_seq,
                            safe_meta,
                            created_at,
                        ],
                    )?;
                    counts.summaries += 1;
                }
            }
            {
                let mut stmt = legacy.prepare(
                    "SELECT scope_key, project_id, thread_id, head_revision_id FROM summary_scopes
                     WHERE head_revision_id IS NOT NULL ORDER BY scope_key",
                )?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let project_id = row_string(row, 1, "project_id")?;
                    let task_id = row_opt_string(row, 2, "thread_id")?;
                    let summary_id = row_string(row, 3, "head_revision_id")?;
                    let (scope_kind, scope_id) = match task_id.as_deref() {
                        Some(tid) => ("task", tid),
                        None => ("project", project_id.as_str()),
                    };
                    let exists: Option<i64> = tx
                        .query_row(
                            "SELECT 1 FROM summaries WHERE id = ?1 AND scope_kind = ?2 AND scope_id = ?3",
                            params![summary_id, scope_kind, scope_id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if exists.is_some() {
                        tx.execute(
                            "INSERT INTO summary_heads(scope_kind, scope_id, summary_id) VALUES (?1, ?2, ?3)",
                            params![scope_kind, scope_id, summary_id],
                        )?;
                    }
                }
            }
        }

        // 13. Handoff packets
        if table_exists(legacy, "handoff_packets")? {
            let has_outcomes = table_exists(legacy, "handoff_outcomes")?;
            let mut stmt = legacy.prepare(
                "SELECT packet_id, thread_id, event_sequence, provider, record_json, prepared_json, sequence
                 FROM handoff_packets ORDER BY sequence",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let packet_id = row_string(row, 0, "packet_id")?;
                let task_id = row_string(row, 1, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let source_sequence = row_i64(row, 2, "event_sequence")?;
                let provider = row_string(row, 3, "provider")?;
                let record_json = row_string(row, 4, "record_json")?;
                let prepared_json = row_string(row, 5, "prepared_json")?;

                let mut outcomes = Vec::<Value>::new();
                if has_outcomes {
                    let mut out_stmt = legacy.prepare(
                        "SELECT outcome, occurred_at FROM handoff_outcomes WHERE packet_id = ?1 ORDER BY sequence",
                    )?;
                    let mut out_rows = out_stmt.query(params![&packet_id])?;
                    while let Some(o_row) = out_rows.next()? {
                        let outcome = row_string(o_row, 0, "outcome")?;
                        let occurred_at = row_string(o_row, 1, "occurred_at")?;
                        outcomes.push(json!({
                            "outcome": outcome,
                            "occurredAt": occurred_at,
                        }));
                    }
                }

                let source_event_id: Option<String> = legacy
                    .query_row(
                        "SELECT event_id FROM orchestration_events WHERE sequence = ?1",
                        params![source_sequence],
                        |r| r.get(0),
                    )
                    .optional()?;

                let packet_val: Value = serde_json::from_str(&record_json)?;
                let target_model = packet_val
                    .as_object()
                    .and_then(|o| o.get("targetModel"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                let created_at = packet_val
                    .as_object()
                    .and_then(|o| o.get("createdAt"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .unwrap_or_else(|| now.clone());

                let safe_record = sanitize_json_text(Some(&record_json))?;
                let safe_prepared = sanitize_json_text(Some(&prepared_json))?;
                let evidence = serde_json::to_string(&json!({
                    "legacySourceEventId": source_event_id,
                    "legacySourceEventSequence": source_sequence,
                    "outcomes": outcomes,
                }))?;

                tx.execute(
                    "INSERT INTO handoffs(id, task_id, source_turn_id, source_event_seq, target_provider,
                      target_model, packet_json, prepared_json, status, evidence_json, created_at)
                     VALUES (?1, ?2, NULL, NULL, ?3, ?4, ?5, ?6, 'historical', ?7, ?8)",
                    params![
                        packet_id,
                        task_id,
                        provider,
                        target_model,
                        safe_record,
                        safe_prepared,
                        evidence,
                        created_at,
                    ],
                )?;
                counts.handoffs += 1;
            }
        }

        // 14. Legacy Claude usage
        if table_exists(legacy, "profile_stats_claude_legacy_usage")? {
            let mut stmt = legacy.prepare(
                "SELECT thread_id, turn_id, tokens
                 FROM profile_stats_claude_legacy_usage ORDER BY thread_id, turn_id",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let task_id = row_string(row, 0, "thread_id")?;
                if !task_projects.contains_key(&task_id) {
                    continue;
                }
                let legacy_turn_id = row_string(row, 1, "turn_id")?;
                let Some(turn_id) = turn_ids
                    .get(&task_id)
                    .and_then(|m| m.get(&legacy_turn_id))
                    .cloned()
                else {
                    continue;
                };
                let token_count = row_i64(row, 2, "tokens")?;
                let observed_at: Option<String> = tx
                    .query_row(
                        "SELECT COALESCE(finished_at, started_at) FROM turns WHERE id = ?1",
                        params![&turn_id],
                        |r| r.get(0),
                    )
                    .optional()?
                    .flatten();
                let evidence = serde_json::to_string(&json!({
                    "source": "profile_stats_claude_legacy_usage",
                }))?;
                tx.execute(
                    "INSERT INTO usage(id, provider, task_id, turn_id, metric, value, unit, evidence_json, observed_at)
                     VALUES (?1, 'claude', ?2, ?3, 'tokens', ?4, 'tokens', ?5, ?6)",
                    params![
                        format!("legacy-usage:claude:{turn_id}"),
                        task_id,
                        turn_id,
                        token_count as f64,
                        evidence,
                        observed_at.unwrap_or_else(|| now.clone()),
                    ],
                )?;
                counts.usage += 1;
            }
        }

        // 15. Receipt + immutability check
        tx.execute(
            "INSERT INTO legacy_imports(source_digest, source_version, imported_at, counts_json)
             VALUES (?1, ?2, ?3, ?4)",
            params![digest, version, now, serde_json::to_string(&counts)?],
        )?;

        if hash_file(absolute_source)? != digest {
            return Err(StorageError::Validation(
                "Legacy database changed during import; the Commander transaction was rolled back."
                    .to_owned(),
            ));
        }

        Ok(())
    })?;

    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::open_store;

    #[test]
    fn imports_v147_fixture_with_surrogate_chunks_redaction_and_idempotency() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join("legacy-v147.sqlite");
        let fixture_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/commander/src/storage/fixtures/legacy-v147.sql");
        let fixture_sql = std::fs::read_to_string(&fixture_path).expect("read v147 fixture");
        {
            let legacy = Connection::open(&legacy_path).unwrap();
            legacy.execute_batch(&fixture_sql).unwrap();
        }
        let digest_before = hash_file(&legacy_path).unwrap();

        let home = dir.path().join("commander-home");
        let db = open_store(Some(&home.to_string_lossy())).unwrap();

        let counts = import_legacy(&db, &legacy_path).unwrap();
        assert_eq!(counts.projects, 1);
        assert_eq!(counts.tasks, 1);
        assert_eq!(counts.turns, 2);
        assert_eq!(counts.messages, 2);
        assert_eq!(counts.sessions, 3);
        assert_eq!(counts.summaries, 2);
        assert_eq!(counts.handoffs, 1);
        assert_eq!(counts.usage, 1);
        assert_eq!(counts.events, 5);

        // Source untouched
        assert_eq!(hash_file(&legacy_path).unwrap(), digest_before);

        // Re-importing is idempotent
        let counts2 = import_legacy(&db, &legacy_path).unwrap();
        assert_eq!(counts2, counts);

        // Surrogate pair chunks merged into crab emoji
        let user_msg: String = db
            .query_row(
                "SELECT content FROM messages WHERE source_id = 'message-user'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(user_msg, "prefix 🦀 suffix remains searchable");

        // Deleted thread excluded
        let deleted_count: i64 = db
            .query_row(
                "SELECT count(*) FROM tasks WHERE id = 'task-deleted'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(deleted_count, 0);

        // Credentials stripped from provider_runtime_events & provider_session_runtime
        let runtime_event_payload: String = db
            .query_row(
                "SELECT payload_json FROM events WHERE source_id = 'runtime-event-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!runtime_event_payload.contains("apiToken"));
        assert!(runtime_event_payload.contains("native runtime output"));

        // All imported sessions are historical_only = 1
        let non_historical: i64 = db
            .query_row(
                "SELECT count(*) FROM provider_sessions WHERE historical_only = 0",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(non_historical, 0);

        // Uncertain delivery recorded
        let uncertain_turns: i64 = db
            .query_row(
                "SELECT count(*) FROM turns WHERE delivery_state = 'uncertain' AND outcome = 'uncertain'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(uncertain_turns, 1);

        // Native capture decoded archive text
        let capture_payload: String = db
            .query_row(
                "SELECT payload_json FROM events WHERE source_id = 'capture-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(capture_payload.contains("native fixture 🦀"));

        // FTS indexed the imported message
        let fts_hits: i64 = db
            .query_row(
                "SELECT count(*) FROM history_fts WHERE history_fts MATCH 'searchable'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_hits, 1);
    }
}
