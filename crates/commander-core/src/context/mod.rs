mod clef;
mod packet;
pub use packet::{prepare_handoff, prepare_recall};

use crate::{credentials::redact_provider_credentials as redact, storage::transaction};
use chrono::{SecondsFormat, Utc};
use commander_protocol::commander::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;
use CommanderSummaryRefreshState::{Current, Empty, Failed};

#[derive(Default, Clone)]
pub struct HandoffInput {
    pub request_id: String,
    pub task_id: String,
    pub current_request: String,
    pub max_chars: Option<u32>,
    pub target_provider: Option<CommanderProvider>,
    pub target_model: Option<String>,
    pub prospective_turn_id: Option<String>,
    pub source_turn_id: Option<String>,
}
#[derive(Default)]
pub struct RecallInput {
    pub request_id: String,
    pub task_id: String,
    pub scope: Option<CommanderRecallScope>,
    pub days: Option<u32>,
    pub query: Option<String>,
    pub max_chars: Option<u32>,
}
pub trait ContextApi: Send + Sync {
    fn refresh_summary(
        &self,
        db: &Connection,
        scope: CommanderSummaryScope,
    ) -> Result<CommanderSummaryRefreshItem, String> {
        refresh_summary(db, scope)
    }
    fn prepare_handoff(
        &self,
        db: &Connection,
        input: HandoffInput,
    ) -> Result<CommanderHandoff, String> {
        prepare_handoff(db, input)
    }
    fn prepare_recall(
        &self,
        db: &Connection,
        input: RecallInput,
    ) -> Result<CommanderHandoff, String> {
        prepare_recall(db, input)
    }
}
pub struct NativeContext;
impl ContextApi for NativeContext {}

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn normalize(text: &str) -> String {
    redact(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn len(s: &str) -> usize {
    s.encode_utf16().count()
}
fn clip(s: &str, max: usize) -> &str {
    let mut left = max;
    for (i, c) in s.char_indices() {
        if c.len_utf16() > left {
            return &s[..i];
        }
        left -= c.len_utf16();
    }
    s
}
fn kind(scope: &CommanderSummaryScope) -> &'static str {
    match scope.kind {
        CommanderSummaryScopeKind::Project => "project",
        CommanderSummaryScopeKind::Task => "task",
    }
}

struct Head {
    id: Option<String>,
    epoch: u64,
    item: CommanderSummaryRefreshItem,
    metadata: Value,
}
impl Head {
    fn empty(scope: &CommanderSummaryScope) -> Self {
        Self {
            id: None,
            epoch: 1,
            item: CommanderSummaryRefreshItem {
                scope: scope.clone(),
                revision: None,
                content: None,
                updated_at: None,
                refresh: Failed,
            },
            metadata: json!({}),
        }
    }
    fn read(db: &Connection, scope: &CommanderSummaryScope) -> rusqlite::Result<Self> {
        let row = db
            .query_row(
                "SELECT s.id,s.epoch,s.revision,s.content,s.metadata_json,s.created_at
            FROM summary_heads h JOIN summaries s ON s.id=h.summary_id
            WHERE h.scope_kind=? AND h.scope_id=? AND s.scope_kind=h.scope_kind AND s.scope_id=h.scope_id",
                params![kind(scope), scope.id],
                |r| {
                    Ok(Self {
                        id: r.get(0)?,
                        epoch: r.get(1)?,
                        item: CommanderSummaryRefreshItem {
                            scope: scope.clone(),
                            revision: r.get(2)?,
                            content: Some(redact(&r.get::<_, String>(3)?)),
                            updated_at: r.get(5)?,
                            refresh: Failed,
                        },
                        metadata: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                    })
                },
            )
            .optional()?;
        Ok(row.unwrap_or_else(|| Self::empty(scope)))
    }
    fn imported_id(&self) -> Option<&str> {
        if let Some(id) = self.metadata["importedSummaryId"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            return Some(id);
        }
        let source = self.metadata["source"].as_str().unwrap_or_default();
        if source.starts_with("commander-context-") || source.starts_with("commander-extractive-") {
            None
        } else {
            self.id.as_deref()
        }
    }
}

#[derive(PartialEq)]
struct Candidate {
    message: bool,
    id: String,
    order: u64,
    at: String,
    text: String,
}
#[derive(Default, PartialEq)]
struct Sources {
    facts: Vec<String>,
    candidates: Vec<Candidate>,
    event_watermark: u64,
    message_watermark: u64,
    message_count: u64,
}

fn event_watermark(db: &Connection, scope: &CommanderSummaryScope) -> rusqlite::Result<u64> {
    let sql = match scope.kind {
        CommanderSummaryScopeKind::Task => {
            "SELECT coalesce(max(sequence),0) FROM events WHERE task_id=?"
        }
        CommanderSummaryScopeKind::Project => {
            "SELECT coalesce(max(sequence),0) FROM events WHERE project_id=? AND task_id IS NULL"
        }
    };
    db.query_row(sql, [&scope.id], |r| r.get(0))
}

fn sources(db: &Connection, scope: &CommanderSummaryScope) -> rusqlite::Result<Sources> {
    let mut src = Sources {
        event_watermark: event_watermark(db, scope)?,
        ..Default::default()
    };
    let id = &scope.id;
    let mut fact = |label: &str, s: String| {
        let text = normalize(&s);
        if !text.is_empty() {
            src.facts.push(format!("{label}: {text}"))
        }
    };
    let filter = match scope.kind {
        CommanderSummaryScopeKind::Project => {
            fact(
                "Project objective",
                db.query_row("SELECT objective FROM projects WHERE id=?", [id], |r| {
                    r.get(0)
                })?,
            );
            "project_id=? AND task_id IS NULL AND kind IN ('project.architecture','project.constraint','project.decision','project.discovery')"
        }
        CommanderSummaryScopeKind::Task => {
            db.query_row(
                "SELECT title,objective,status FROM tasks WHERE id=?",
                [id],
                |r| {
                    fact("Task", r.get(0)?);
                    fact("Task objective", r.get(1)?);
                    fact("Task status", r.get(2)?);
                    Ok(())
                },
            )?;
            (src.message_watermark, src.message_count) = db.query_row("SELECT coalesce(max(ordinal),0),count(*) FROM messages WHERE task_id=? AND role IN ('user','assistant')", [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let mut query = db.prepare(
                "SELECT id,ordinal,role,substr(content,1,4001),created_at FROM messages
                WHERE task_id=? AND role IN ('user','assistant') AND length(content)>0 ORDER BY ordinal DESC LIMIT 200",
            )?;
            let mut rows = query.query([id])?;
            while let Some(row) = rows.next()? {
                let text = normalize(&row.get::<_, String>(3)?);
                if !text.is_empty() {
                    src.candidates.push(Candidate {
                        message: true,
                        id: row.get(0)?,
                        order: row.get(1)?,
                        at: row.get(4)?,
                        text: format!("{}: {text}", row.get::<_, String>(2)?),
                    });
                }
            }
            "task_id=? AND kind IN ('task.architecture','task.constraint','task.decision','task.discovery','task.progress','task.unresolved')"
        }
    };
    let sql = format!("SELECT id,kind,substr(payload_json,1,4001),sequence,created_at FROM events WHERE {filter} ORDER BY sequence DESC LIMIT 100");
    let mut query = db.prepare(&sql)?;
    let mut rows = query.query([id])?;
    while let Some(row) = rows.next()? {
        let kind = row.get::<_, String>(1)?;
        let payload: Value = serde_json::from_str(&row.get::<_, String>(2)?).unwrap_or_default();
        let fields = [kind.split_once('.').unwrap().1, "text", "summary"];
        let text = fields
            .iter()
            .filter_map(|&f| {
                let value = normalize(payload[f].as_str()?);
                (!value.is_empty()).then(|| format!("{f}: {value}"))
            })
            .collect::<Vec<_>>()
            .join("; ");
        if !text.is_empty() {
            src.candidates.push(Candidate {
                message: false,
                id: row.get::<_, i64>(0)?.to_string(),
                order: row.get(3)?,
                at: row.get(4)?,
                text: format!("{kind}: {text}"),
            })
        }
    }
    src.candidates
        .sort_by(|a, b| (&b.at, b.message, b.order).cmp(&(&a.at, a.message, a.order)));
    Ok(src)
}

fn extract<'a>(lines: impl Iterator<Item = &'a str>) -> String {
    let mut seen = HashSet::new();
    let mut result = String::new();
    for line in lines {
        if line.is_empty() || !seen.insert(line.to_lowercase()) {
            continue;
        }
        if !result.is_empty() {
            result.push('\n')
        }
        result.push_str("- ");
        result.push_str(line);
        if len(&result) >= 8000 {
            result.truncate(clip(&result, 8000).len());
            break;
        }
    }
    result
}

fn refresh(db: &Connection, head: &Head) -> rusqlite::Result<CommanderSummaryRefreshItem> {
    let scope = &head.item.scope;
    let expected = transaction(db, |db| sources(db, scope))?;
    let imported_id = head.imported_id();
    let mut facts = expected.facts.clone();
    if let Some(id) = imported_id {
        if let Some(content) = db.query_row("SELECT substr(content,1,4001) FROM summaries WHERE id=? AND scope_kind=? AND scope_id=?", params![id, kind(scope), scope.id], |r| r.get::<_, String>(0)).optional()? {
            let text: String = normalize(&content).chars().take(4000).collect();
            if !text.is_empty() {
                facts.push(format!("Imported knowledge: {text}"))
            }
        }
    }
    let candidates = expected.candidates.iter().map(|c| c.text.as_str());
    let source = redact(&candidates.clone().collect::<Vec<_>>().join("\n"));
    let bounded: String = source.chars().take(4000).collect();
    let truncated = bounded.len() < source.len();
    let classification = clef::classify(&bounded, truncated);
    let content = extract(
        facts
            .iter()
            .map(String::as_str)
            .chain(candidates.filter(|_| classification["decision"] != "discard")),
    );
    let mut item = head.item.clone();
    if content.is_empty() {
        item.refresh = Empty;
        return Ok(item);
    }
    let metadata = json!({
        "source":"commander-context-v2","sourceEventSequence":expected.event_watermark,
        "sourceMessageOrdinal":expected.message_watermark,"importedSummaryId":imported_id,
        "classification":classification,"candidateCount":expected.candidates.len(),
        "candidateTextTruncated":truncated,"messageCount":expected.message_count
    });
    transaction(db, |db| {
        if Head::read(db, scope)?.id != head.id || sources(db, scope)? != expected {
            return Ok(item);
        }
        item.refresh = Current;
        if item.content.as_deref() == Some(&content) && head.metadata == metadata {
            return Ok(item);
        }
        let id = format!("summary:{}", Uuid::new_v4());
        let revision = item.revision.unwrap_or(0) + 1;
        let at = now();
        db.execute(
            "INSERT INTO summaries(id,scope_kind,scope_id,epoch,revision,content,source_event_seq,metadata_json,created_at)
            VALUES (?,?,?,?,?,?,?,?,?)",
            params![id, kind(scope), scope.id, head.epoch, revision, content, expected.event_watermark, metadata.to_string(), at],
        )?;
        db.execute(
            "INSERT INTO summary_heads(scope_kind,scope_id,summary_id) VALUES (?,?,?)
            ON CONFLICT(scope_kind,scope_id) DO UPDATE SET summary_id=excluded.summary_id",
            params![kind(scope), scope.id, id],
        )?;
        item.updated_at = Some(at);
        item.revision = Some(revision);
        item.content = Some(content);
        Ok(item)
    })
}

pub fn refresh_summary(
    db: &Connection,
    scope: CommanderSummaryScope,
) -> Result<CommanderSummaryRefreshItem, String> {
    let previous = match Head::read(db, &scope) {
        Ok(head) => head,
        Err(_) => return Ok(Head::empty(&scope).item),
    };
    Ok(refresh(db, &previous).unwrap_or(previous.item))
}
#[cfg(test)]
mod tests;
