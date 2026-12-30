//! Task sandbox identity, locking, dispatch and lifecycle.
mod runtime;
mod sbx;

use runtime::{SandboxRuntime, State};

use crate::{credentials::redact_provider_credentials, worktree::safe_segment};
use commander_protocol::CommanderTask;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

#[derive(Debug)]
pub enum Action {
    Create,
    Status,
    Stop,
    Restart,
    Rebuild,
    Remove,
    Exec { argv: Vec<String>, detach: bool },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub name: String,
    pub state: String,
    pub ports: Vec<String>,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub agent: Option<String>,
    pub template: Option<String>,
    #[serde(default)]
    pub ports: Vec<u16>,
}

impl Config {
    pub fn validate(&self) -> Result<(), String> {
        if let Some(agent) = &self.agent {
            if !matches!(agent.as_str(), "codex" | "claude") || self.template.is_some() {
                return Err(
                    "Choose --agent codex or --agent claude without a custom template.".into(),
                );
            }
        }
        if let Some(template) = &self.template {
            if template.len() > 255
                || !template.starts_with(|c: char| c.is_ascii_alphanumeric())
                || !template
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"./_:-@".contains(&b))
                || template.contains("..")
                || template.contains("://")
                || redact_provider_credentials(template) != *template
            {
                return Err("Supply a Docker Sandboxes template reference.".into());
            }
        }
        if self.ports.len() > 32
            || self
                .ports
                .iter()
                .enumerate()
                .any(|(i, p)| *p == 0 || self.ports[..i].contains(p))
        {
            return Err("Specify up to 32 distinct TCP ports from 1 to 65535.".into());
        }
        Ok(())
    }

    fn from_project(root: &Path) -> Result<Self, String> {
        let path = root.join(".commander-sandbox.json");
        let err = "Expected a regular .commander-sandbox.json with optional template and ports.";
        let meta = match path.symlink_metadata() {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(_) => return Err(err.into()),
        };
        if !meta.is_file() || meta.len() > 8192 {
            return Err(err.into());
        }
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|f| f.take(8193).read_to_end(&mut bytes))
            .map_err(|_| err)?;
        let config: Self = serde_json::from_slice(&bytes).map_err(|_| err)?;
        if config.agent.is_some() {
            return Err("Select the sandbox agent explicitly with --agent.".into());
        }
        Ok(config)
    }
}

// Records written before runtime selection always belong to sbx.
fn legacy_runtime() -> String {
    sbx::SbxRuntime::ID.into()
}

#[derive(Serialize, Deserialize)]
struct Record {
    #[serde(default = "legacy_runtime")]
    runtime: String,
    task_id: String,
    token: String,
    config: Config,
}

// Keep the lock on a stable sibling while atomically publishing the record.
// The key follows Git's physical worktree, including normalization of task IDs.
struct Slot {
    lock: File,
    record: PathBuf,
    root: PathBuf,
}

fn relative_root(task: &CommanderTask) -> PathBuf {
    PathBuf::from(safe_segment(&task.project_id)).join(safe_segment(&task.id))
}

pub(crate) fn record_path(home: &Path, task: &CommanderTask) -> PathBuf {
    let key = hex::encode(Sha256::digest(
        relative_root(task).to_string_lossy().to_ascii_lowercase(),
    ));
    home.join("sandboxes").join(format!("{key}.json"))
}

impl Slot {
    fn acquire(home: &Path, task: &CommanderTask, action: &Action) -> Result<Self, String> {
        let record = record_path(home, task);
        let dir = home.join("sandboxes");
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(record.with_extension("lock"))
            .map_err(|e| e.to_string())?;
        match action {
            Action::Exec { .. } | Action::Status | Action::Stop => lock.try_lock_shared(),
            _ => lock.try_lock(),
        }
        .map_err(|_| "Another operation owns this sandbox. Retry when it finishes.")?;
        Ok(Self {
            lock,
            record,
            // The stored spelling, so short and long Windows paths name one workspace.
            root: task.worktree_path.as_ref().map_or_else(
                || home.join("worktrees").join(relative_root(task)),
                PathBuf::from,
            ),
        })
    }

    fn save(&self, record: &Record) -> Result<(), String> {
        let mut temp = tempfile::NamedTempFile::new_in(self.record.parent().unwrap())
            .map_err(|e| e.to_string())?;
        let bytes = serde_json::to_vec(record).map_err(|e| e.to_string())?;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        temp.persist_noclobber(&self.record)
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

impl Slot {
    fn validate(&self, home: &Path, task: &CommanderTask, action: &Action) -> Result<(), String> {
        if !task.project_id.starts_with("commander:project:")
            || !task.id.starts_with("commander:task:")
        {
            return Err("Sandboxes require a local Commander task and project.".into());
        }
        if !matches!(action, Action::Remove | Action::Status | Action::Stop) {
            let expected = fs::canonicalize(home)
                .map_err(|e| e.to_string())?
                .join("worktrees")
                .join(relative_root(task));
            if task.archived_at.is_some()
                || task.worktree_path.is_none()
                || self.root.canonicalize().ok().as_ref() != Some(&expected)
                || !self
                    .root
                    .join(".git")
                    .symlink_metadata()
                    .is_ok_and(|m| m.is_file())
            {
                return Err("A dedicated Commander Git worktree is required.".into());
            }
        }
        Ok(())
    }
}
fn parse_record(bytes: &[u8], task: &CommanderTask, runtime: &str) -> Result<Record, String> {
    let record: Record = serde_json::from_slice(bytes).map_err(|_| "Invalid sandbox record.")?;
    if record.task_id != task.id || Uuid::parse_str(&record.token).is_err() {
        return Err("Invalid sandbox identity.".into());
    }
    if record.runtime != runtime {
        return Err("The configured sandbox runtime is unavailable.".into());
    }
    record.config.validate()?;
    Ok(record)
}

pub fn configured(home: &Path, task: &CommanderTask) -> Result<bool, String> {
    record_path(home, task)
        .try_exists()
        .map_err(|e| e.to_string())
}

pub(crate) use sbx::Guest;
/// Hold the shared lease until terminal evidence is committed, even for
/// a local worktree that another client might try to sandbox.
pub(crate) fn turn_target(
    home: &Path,
    task: &CommanderTask,
    project: &Path,
) -> Result<(File, Option<Guest>), String> {
    let slot = Slot::acquire(home, task, &Action::Status)?;
    let bytes = match fs::read(&slot.record) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((slot.lock, None)),
        Err(e) => return Err(e.to_string()),
    };
    let record = parse_record(&bytes, task, sbx::SbxRuntime::ID)?;
    slot.validate(
        home,
        task,
        &Action::Exec {
            argv: vec![],
            detach: false,
        },
    )?;
    let guest = Guest::open(
        &slot.root,
        project,
        &format!("commander-{}", record.token),
        record.config.agent,
    )?;
    Ok((slot.lock, Some(guest)))
}

pub(crate) fn guard_removal(home: &Path, task: &CommanderTask) -> Result<File, String> {
    let slot = Slot::acquire(home, task, &Action::Remove)?;
    if slot.record.try_exists().map_err(|e| e.to_string())? {
        return Err(format!(
            "Remove the sandbox first with task sandbox remove {}",
            task.id
        ));
    }
    Ok(slot.lock)
}

pub async fn run(
    home: &Path,
    task: &CommanderTask,
    project: &Path,
    action: Action,
    config: Option<Config>,
) -> Result<Report, String> {
    run_with::<sbx::SbxRuntime>(home, task, project, action, config).await
}

async fn run_with<R: SandboxRuntime>(
    home: &Path,
    task: &CommanderTask,
    project: &Path,
    action: Action,
    config: Option<Config>,
) -> Result<Report, String> {
    let slot = Slot::acquire(home, task, &action)?;
    slot.validate(home, task, &action)?;
    let (record, fresh) = match fs::read(&slot.record) {
        Ok(bytes) => {
            let record = parse_record(&bytes, task, R::ID)?;
            if config.is_some_and(|c| c != record.config) {
                return Err(
                    "Remove the existing sandbox before changing its configuration.".into(),
                );
            }
            (record, false)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && matches!(action, Action::Create) => {
            let config = match config {
                Some(c) => c,
                None => Config::from_project(&slot.root)?,
            };
            config.validate()?;
            (
                Record {
                    runtime: R::ID.into(),
                    task_id: task.id.clone(),
                    token: Uuid::new_v4().to_string(),
                    config,
                },
                true,
            )
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("No sandbox configured for this task.".into());
        }
        Err(e) => return Err(e.to_string()),
    };
    let name = format!("commander-{}", record.token);
    // A missing client or a failed inspection must not turn a sandbox
    // request into permission to launch providers locally.
    if fresh {
        slot.save(&record)?;
    }
    let mut runtime = R::new(&slot.root, project, &name)?;
    let state = runtime.inspect().await?;
    if fresh && state != State::Missing {
        return Err("Sandbox name already in use.".into());
    }
    let report = runtime::apply(&mut runtime, name, state, &record.config, &action).await?;
    if matches!(action, Action::Remove) {
        fs::remove_file(&slot.record).map_err(|e| e.to_string())?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_file_cannot_add_host_mounts_or_launch_flags() {
        let project = tempfile::tempdir().unwrap();
        let file = project.path().join(".commander-sandbox.json");
        for input in [
            r#"{"template":"node","mounts":["/:/host"]}"#,
            r#"{"template":"node","env":{"SECRET":"value"}}"#,
            r#"{"template":"--privileged"}"#,
            r#"{"template":"node","ports":[0]}"#,
            r#"{"template":"node","ports":[8080,8080]}"#,
            r#"{"template":"node","ports":[65536]}"#,
        ] {
            fs::write(&file, input).unwrap();
            assert!(Config::from_project(project.path())
                .and_then(|c| c.validate())
                .is_err());
        }
    }
}
