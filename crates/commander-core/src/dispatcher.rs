use crate::{
    context::{ContextApi, HandoffInput, NativeContext, RecallInput},
    credentials::redact_provider_credentials as redact,
    process_runtime::{inspect_process, ProcessPresence},
    providers::{validate_provider_model, NativeProviders, ProviderApi, RunProviderInput},
    pstack::*,
    storage::{open_store_at, transaction},
    usage_cache::*,
    worktree::*,
};
use chrono::{SecondsFormat, Utc};
use commander_protocol::{commander::*, provider::*};
use rusqlite::{params, Connection, OptionalExtension, Params, Row};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::Duration,
};
use CommanderCommand as C;
use CommanderSummaryScope as Scope;
use CommanderValue as V;
use ProviderPermissionProfile as Permission;
mod approvals;
mod history;
mod ownership;
mod panels;
mod projects;
mod turns;
#[path = "workflows.rs"]
pub mod workflows;
use history::*;
use ownership::*;
use projects::*;
use turns::sandbox_of;

type Publisher = Arc<dyn Fn(CommanderEvent) + Send + Sync>;
type Result<T> = std::result::Result<T, Fault>;

#[derive(Debug, thiserror::Error)]
enum Fault {
    #[error("{1}")]
    Command(&'static str, String),
    #[error("Database operation failed")]
    Db(#[from] rusqlite::Error),
    #[error("Stored data is invalid")]
    Json(#[from] serde_json::Error),
}

fn fault(code: &'static str, msg: impl Into<String>) -> Fault {
    Fault::Command(code, msg.into())
}
fn ensure(condition: bool, code: &'static str, msg: impl Into<String>) -> Result<()> {
    if condition {
        Ok(())
    } else {
        Err(fault(code, msg))
    }
}
fn conflict() -> Fault {
    fault(
        "IDEMPOTENCY_CONFLICT",
        "Request ID already used for a different command.",
    )
}
fn busy() -> Fault {
    fault(
        "PROJECT_BUSY",
        "This thread or workspace already has active work.",
    )
}
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn hash(value: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(value))
}
fn trim_limit(value: &str, limit: usize) -> String {
    let mut remaining = limit;
    value
        .chars()
        .take_while(|c| {
            if c.len_utf16() <= remaining {
                remaining -= c.len_utf16();
                true
            } else {
                false
            }
        })
        .collect()
}
fn name(value: impl serde::Serialize) -> String {
    json!(value).as_str().expect("string enum").to_owned()
}
fn absolute(path: &str) -> Result<&Path> {
    ensure(
        Path::new(path).is_absolute(),
        "PROJECT_ROOT_NOT_ABSOLUTE",
        "Project root must be an absolute path.",
    )?;
    Ok(Path::new(path))
}
fn block_on<F: std::future::Future>(f: F) -> F::Output {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.block_on(f)
    } else {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("I/O runtime")
            .block_on(f)
    }
}
fn query<T>(
    db: &Connection,
    sql: &str,
    args: impl Params,
    mut map: impl FnMut(&Row) -> Result<T>,
) -> Result<Vec<T>> {
    let mut stmt = db.prepare(sql)?;
    let mut rows = stmt.query(args)?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        items.push(map(row)?);
    }
    Ok(items)
}
fn exists(db: &Connection, sql: &str, args: impl Params) -> Result<bool> {
    Ok(db.prepare(sql)?.exists(args)?)
}
fn enum_col<T: DeserializeOwned>(row: &Row, key: &str) -> Result<T> {
    Ok(serde_json::from_value(json!(
        row.get::<_, Option<String>>(key)?
    ))?)
}
fn json_col<T: DeserializeOwned>(row: &Row, key: &str) -> Result<T> {
    Ok(serde_json::from_str(&row.get::<_, String>(key)?)?)
}

struct FetchUsage(Arc<dyn ProviderApi>);
impl UsageFetcher for FetchUsage {
    fn fetch<'a>(&'a self, p: ProviderId, e: Option<&'a str>) -> UsageFetchFuture<'a> {
        let providers = self.0.clone();
        let exe = e.map(str::to_owned);
        Box::pin(async move {
            tokio::task::spawn_blocking(move || providers.get_provider_usage(p, exe.as_deref()))
                .await
                .map_err(|_| "Usage unavailable".into())
        })
    }
}
pub struct Commander {
    home: PathBuf,
    db: Arc<Mutex<Connection>>,
    leases: Mutex<HashMap<(String, String), Lease>>,
    providers: Arc<dyn ProviderApi>,
    context: Arc<dyn ContextApi>,
    quota: UsageCacheReader<FetchUsage>,
    publish: Publisher,
    closing: AtomicBool,
}
pub fn open_commander(home: &Path, publish: Publisher) -> std::result::Result<Commander, String> {
    open_with_apis(
        home,
        publish,
        Arc::new(NativeProviders),
        Arc::new(NativeContext),
    )
}
pub fn open_with_apis(
    home: &Path,
    publish: Publisher,
    providers: Arc<dyn ProviderApi>,
    context: Arc<dyn ContextApi>,
) -> std::result::Result<Commander, String> {
    let db = Arc::new(Mutex::new(
        open_store_at(&home.join("userdata/commander.sqlite")).map_err(|e| e.to_string())?,
    ));
    let quota = UsageCacheReader::new(db.clone(), FetchUsage(providers.clone()));
    let commander = Commander {
        home: home.to_owned(),
        db,
        leases: Mutex::default(),
        providers,
        context,
        quota,
        publish,
        closing: AtomicBool::new(false),
    };
    commander
        .write(recover_dead_owners_on_open)
        .map_err(|e| e.to_string())?;
    Ok(commander)
}

impl Commander {
    fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().expect("Commander database")
    }
    fn write<T>(
        &self,
        op: impl FnOnce(&Connection, &mut Vec<CommanderEvent>) -> Result<T>,
    ) -> Result<T> {
        let mut events = vec![];
        let value = transaction(&self.db(), |db| op(db, &mut events))?;
        for event in events {
            (self.publish)(event);
        }
        Ok(value)
    }
    pub fn dispatch(
        &self,
        request_id: String,
        command: C,
        cancel: Arc<AtomicBool>,
    ) -> CommanderResult {
        let kind = command.command_type().to_owned();
        let result = if !(1..=128).contains(&request_id.len())
            || !request_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
            || redact(&request_id) != request_id
        {
            Err(fault("INVALID_REQUEST_ID", "Invalid request ID."))
        } else {
            self.execute(&request_id, command, &cancel)
        };
        match result {
            Ok(value) => CommanderResult::Ok {
                request_id,
                command: kind,
                value,
            },
            Err(e) => {
                let (code, message) = match e {
                    Fault::Command(c, m) => (c, redact(&m)),
                    _ => (
                        "COMMAND_FAILED",
                        "Commander could not complete the command.".into(),
                    ),
                };
                CommanderResult::Err {
                    request_id,
                    command: Some(kind),
                    error: CommanderErrorPayload {
                        code: code.into(),
                        message,
                        details: None,
                    },
                }
            }
        }
    }
    fn execute(&self, req: &str, cmd: C, cancel: &AtomicBool) -> Result<V> {
        let raw = serde_json::to_string(&cmd)?;
        ensure(
            redact(&raw) == raw,
            "SENSITIVE_INPUT",
            "Remove credentials before continuing.",
        )?;
        match cmd {
            C::Help { topic } => Ok(V::Help(crate::help::get_commander_help(topic.as_deref()))),
            C::TurnsStart { .. }
            | C::TurnsResume { .. }
            | C::TurnsHandoff { .. }
            | C::TurnsContinue { .. } => self.start_turn(req, cmd, cancel, None),
            C::TurnsStop { turn_id } => self.stop(req, &turn_id),
            C::ApprovalsList { task_id } => self.approvals(task_id.as_deref()),
            C::ApprovalsAnswer {
                approval_id,
                answer,
            } => self.answer_approval(req, &approval_id, answer),
            C::TurnsReconcile {
                turn_id,
                resolution,
                evidence,
            } => self.reconcile(req, &turn_id, resolution, &evidence),
            C::WorkflowsPlan { .. }
            | C::WorkflowsVerify { .. }
            | C::WorkflowsSynthesize { .. }
            | C::WorkflowsImplement { .. } => self.workflow(req, cmd, cancel),
            C::PanelsRun { .. } => self.panel(req, cmd, cancel),
            C::ProvidersList => std::thread::scope(|s| {
                let jobs: Vec<_> = PROVIDER_IDS
                    .iter()
                    .map(|&p| s.spawn(move || self.status(p)))
                    .collect();
                let providers = jobs
                    .into_iter()
                    .map(|job| job.join().expect("provider probe"))
                    .collect::<Result<_>>()?;
                Ok(V::Providers { providers })
            }),
            C::ProvidersConfigure {
                provider,
                executable,
            } => {
                if let Some(exe) = executable {
                    if let Some(path) = &exe {
                        let valid = if crate::process_runtime::has_path_separator(path) {
                            Path::new(path).is_absolute() && !path.ends_with(['/', '\\'])
                        } else {
                            !path.contains(char::is_whitespace)
                                && !path.contains(':')
                                && !path.starts_with('-')
                                && path != "."
                                && path != ".."
                        };
                        ensure(valid && !path.is_empty()&&path.trim()==path && path.encode_utf16().count()<=4096 && !path.contains(char::is_control)&&!path.split_whitespace().skip(1).any(|p|p.starts_with('-')),"INVALID_PROVIDER_EXECUTABLE","Provider executable must be one bare name or an absolute path without arguments.")?;
                    }
                    self.db().execute("INSERT INTO provider_configs(provider,settings_json,updated_at) VALUES(?1,json_patch('{}',?2),?3)
 ON CONFLICT(provider) DO UPDATE SET settings_json=json_patch(settings_json,?2),updated_at=?3",params![provider.as_str(),json!({"executable":exe}).to_string(),now()])?;
                }
                Ok(V::Provider {
                    provider: self.status(provider)?.into(),
                })
            }
            C::ProvidersProbe { provider } => Ok(V::Provider {
                provider: self.status(provider)?.into(),
            }),
            C::ProvidersUsage {
                provider,
                refresh,
                cache_only,
            } => Ok(V::Usage {
                usage: self
                    .usage(
                        provider,
                        refresh.unwrap_or(false),
                        cache_only.unwrap_or(false),
                    )?
                    .into(),
            }),
            C::SummariesRefresh { scope } => {
                let project = scope_project(&self.db(), &scope)?;
                let _lease = self.reserve(&project, &project.root_path, None)?;
                let value = self.refresh(scope)?;
                Ok(V::Summary {
                    summary: CommanderSummary {
                        scope: value.scope,
                        revision: value.revision,
                        updated_at: value.updated_at,
                        content: value.content,
                    },
                })
            }
            C::HandoffsPrepare { ref task_id, .. } | C::RecallPrepare { ref task_id, .. } => {
                let (_, p) = self.task_project(task_id)?;
                let _lease = self.reserve(&p, &p.root_path, None)?;
                let handoff = match cmd {
                    C::HandoffsPrepare {
                        task_id,
                        current_request,
                        max_chars,
                    } => self.context.prepare_handoff(
                        &self.db(),
                        HandoffInput {
                            request_id: req.into(),
                            task_id,
                            current_request,
                            max_chars,
                            target_provider: None,
                            target_model: None,
                            source_turn_id: None,
                            prospective_turn_id: None,
                        },
                    ),
                    C::RecallPrepare {
                        task_id,
                        scope,
                        days,
                        query,
                        max_chars,
                    } => self.context.prepare_recall(
                        &self.db(),
                        RecallInput {
                            request_id: req.into(),
                            task_id,
                            scope,
                            days,
                            query,
                            max_chars,
                        },
                    ),
                    _ => unreachable!(),
                }
                .map_err(|_| fault("CONTEXT_FAILED", "Could not prepare context."))?;
                Ok(V::Handoff {
                    handoff: handoff.into(),
                })
            }
            C::ProjectsList
            | C::ProjectsCreate { .. }
            | C::ProjectsGet { .. }
            | C::ProjectsUpdate { .. }
            | C::ProjectsDelete { .. }
            | C::ProjectsDoctor { .. }
            | C::ProjectsIssues { .. }
            | C::ProjectsRepositories
            | C::ProjectsInspect { .. }
            | C::ProjectsClone { .. }
            | C::TasksList { .. }
            | C::TasksCreate { .. }
            | C::TasksArchive { .. }
            | C::TasksDelete { .. }
            | C::TasksUpdate { .. }
            | C::TasksWorktreeCreate { .. }
            | C::TasksWorktreeRemove { .. }
            | C::TasksWorktreeStatus { .. } => self.project_command(req, cmd, cancel),
            C::HistoryGet { .. }
            | C::HistorySearch { .. }
            | C::EventsGet { .. }
            | C::TasksOverview { .. }
            | C::TasksDiff { .. }
            | C::TasksUsage { .. }
            | C::TasksGet { .. }
            | C::ArtifactsList { .. }
            | C::DecisionsGet { .. }
            | C::SummariesGet { .. }
            | C::PanelsList { .. }
            | C::PanelsGet { .. } => self.history(cmd),
        }
    }

    fn executable(&self, p: ProviderId) -> Result<Option<String>> {
        Ok(self.db().query_row("SELECT json_extract(settings_json,'$.executable') FROM provider_configs WHERE provider=?",[p.as_str()],|r|r.get(0)).optional()?.flatten())
    }
    fn status(&self, p: ProviderId) -> Result<CommanderProviderStatus> {
        let exe = self.executable(p)?;
        let probe = self.providers.probe_provider(p, exe.as_deref());
        ensure(
            probe.provider == p && is_provider_probe(&json!(probe)),
            "PROVIDER_PROTOCOL",
            "Provider probe returned invalid data.",
        )?;
        Ok(CommanderProviderStatus {
            provider: p,
            installed: probe.installed,
            authentication: probe.authentication,
            capabilities: probe.capabilities,
            models: probe.models,
            executable: probe.executable.or(exe),
            version: probe.version,
            pstack: probe
                .pstack
                .or_else(|| Some(detect_pstack_for_provider(p, None))),
            last_route: self.last_route(p)?,
        })
    }
    fn last_route(&self, p: ProviderId) -> Result<Option<CommanderLastRoute>> {
        let row: Option<(Option<String>, Option<String>)> = self.db().query_row("SELECT model,json_extract(metadata_json,'$.reasoningEffort') FROM turns WHERE provider=? AND json_extract(metadata_json,'$.imported') IS NOT 1 AND json_extract(metadata_json,'$.workflow') IS NOT 1 AND request_id NOT GLOB '*:seat:*' AND request_id NOT GLOB '*:judge:turn' ORDER BY rowid DESC LIMIT 1",[p.as_str()],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        Ok(row.map(|(model, effort)| CommanderLastRoute {
            model,
            reasoning_effort: effort.and_then(|e| e.parse().ok()),
        }))
    }
    fn usage(&self, p: ProviderId, force: bool, cache: bool) -> Result<CommanderProviderUsage> {
        let exe = self.executable(p)?;
        let report = block_on(self.quota.read(p, exe.as_deref(), force, cache));
        ensure(
            self.executable(p)? == exe,
            "PROVIDER_CHANGED",
            "Provider configuration changed. Refresh usage again.",
        )?;
        let mut totals = json!({});
        query(&self.db(),"SELECT metric,SUM(value) FROM usage WHERE provider=? AND unit='tokens' GROUP BY metric",[p.as_str()],|r|{
 if let Ok(n)=r.get::<_,f64>(1){if n.fract()==0.0 && n>=0.0 && n<=MAX_SAFE_INTEGER as f64 {totals[r.get::<_,String>(0)?]=json!(n as u64);}}
 Ok(())
 })?;
        Ok(CommanderProviderUsage {
            provider: p,
            windows: quota_windows(&report),
            supported: report.supported,
            observed_at: report.observed_at,
            source: report.source,
            message: report.message,
            recorded_totals: serde_json::from_value(totals)?,
        })
    }
    fn refresh(&self, scope: Scope) -> Result<CommanderSummaryRefreshItem> {
        match self.context.refresh_summary(&self.db(), scope.clone()) {
            Ok(s) => Ok(s),
            Err(_) => {
                let old = summary(&self.db(), scope)?;
                Ok(CommanderSummaryRefreshItem {
                    scope: old.scope,
                    revision: old.revision,
                    updated_at: old.updated_at,
                    content: old.content,
                    refresh: CommanderSummaryRefreshState::Failed,
                })
            }
        }
    }
    fn refresh_both(&self, t: &CommanderTask) -> Result<CommanderTurnSummaryRefresh> {
        Ok(CommanderTurnSummaryRefresh {
            task: self.refresh(Scope::task(&t.id))?,
            project: self.refresh(Scope::project(&t.project_id))?,
        })
    }
}

fn append(
    db: &Connection,
    events: &mut Vec<CommanderEvent>,
    req: &str,
    mut payload: Value,
) -> Result<u64> {
    let project = payload["projectId"]
        .as_str()
        .ok_or_else(|| fault("EVENT_OWNER_REQUIRED", "Event owner required."))?
        .to_owned();
    let task = payload["taskId"].as_str().map(str::to_owned);
    let seq: u64 = if let Some(t) = &task {
        db.query_row(
            "SELECT COALESCE(MAX(sequence),0)+1 FROM events WHERE task_id=?",
            [t],
            |r| r.get(0),
        )?
    } else {
        db.query_row(
            "SELECT COALESCE(MAX(sequence),0)+1 FROM events WHERE task_id IS NULL AND project_id=?",
            [&project],
            |r| r.get(0),
        )?
    };
    let at = now();
    payload["requestId"] = json!(req);
    payload["at"] = json!(at);
    payload["eventSeq"] = json!(seq);
    let event: CommanderEvent = serde_json::from_value(payload.clone())?;
    db.execute("INSERT INTO events(project_id,task_id,turn_id,request_id,sequence,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?)",params![project,task,payload["turnId"].as_str(),req,seq,event.event_type(),serde_json::to_string(&event)?,at])?;
    events.push(event);
    Ok(seq)
}
fn context_error(message: String) -> Fault {
    if message == "IDEMPOTENCY_CONFLICT" {
        conflict()
    } else {
        fault("CONTEXT_FAILED", "Could not prepare context.")
    }
}
#[cfg(test)]
mod tests;
