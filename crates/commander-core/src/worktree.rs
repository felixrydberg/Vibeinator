use crate::process_runtime::{run_async_command, EnvMap, RunAsyncOptions};
use commander_protocol::CommanderWorktreeStatus;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const MAX_GIT_OUTPUT_BYTES: usize = 65_536;
const WORKTREE_REMOVE_TIMEOUT_MS: u64 = 300_000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WorktreeError {
    #[error("{0}")]
    InvalidInput(String),
    #[error("{0}")]
    GitFailed(String),
    #[error("I/O error: {0}")]
    Io(String),
}

#[derive(Debug, Clone)]
pub struct GitCommandResult {
    pub status: Option<i32>,
    pub stdout: String,
    pub stdout_truncated: bool,
    pub stderr: String,
    pub error: Option<String>,
}

pub async fn run_git(
    cwd: &Path,
    args: &[String],
    timeout_ms: u64,
    env: Option<EnvMap>,
) -> GitCommandResult {
    run_git_with_stdin(cwd, args, timeout_ms, env, None).await
}

pub async fn run_git_with_stdin(
    cwd: &Path,
    args: &[String],
    timeout_ms: u64,
    env: Option<EnvMap>,
    stdin_bytes: Option<Vec<u8>>,
) -> GitCommandResult {
    let opts = RunAsyncOptions {
        cwd: cwd.to_path_buf(),
        env,
        timeout: Duration::from_millis(timeout_ms),
        max_stdout_bytes: MAX_GIT_OUTPUT_BYTES,
        max_stderr_bytes: MAX_GIT_OUTPUT_BYTES,
        fail_on_overflow: false,
        own_process_group: false,
        excluded_directories: Vec::new(),
        stdin_bytes,
    };
    let res = run_async_command("git", args, &opts, None).await;
    GitCommandResult {
        status: res.status,
        stdout: res.stdout,
        stdout_truncated: res.stdout_truncated,
        stderr: res.stderr,
        error: res.error,
    }
}

pub(crate) fn safe_segment(value: &str) -> String {
    let mut cleaned = String::with_capacity(value.len());
    let mut prev_underscore = false;
    for ch in value.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            cleaned.push(ch);
            prev_underscore = false;
        } else if !prev_underscore {
            cleaned.push('_');
            prev_underscore = true;
        }
    }
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "item".to_owned()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn normalize_path(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            other => out.push(other),
        }
    }
    out
}

pub(crate) fn is_inside(parent_dir: &Path, candidate_path: &Path) -> bool {
    let parent = normalize_path(parent_dir);
    let candidate = normalize_path(candidate_path);
    #[cfg(windows)]
    {
        let p = parent
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        let c = candidate
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        c == p || c.starts_with(&format!("{p}\\"))
    }
    #[cfg(not(windows))]
    {
        candidate == parent || candidate.starts_with(&parent)
    }
}

pub fn worktree_path_for_task(
    commander_home: &Path,
    project_id: &str,
    task_id: &str,
    project_root: &Path,
) -> Result<PathBuf, WorktreeError> {
    let worktrees_root = normalize_path(&commander_home.join("worktrees"));
    let target = normalize_path(
        &worktrees_root
            .join(safe_segment(project_id))
            .join(safe_segment(task_id)),
    );
    if !is_inside(&worktrees_root, &target) {
        return Err(WorktreeError::InvalidInput(
            "Computed worktree path escaped Commander worktrees root.".to_owned(),
        ));
    }
    if is_inside(project_root, &target) {
        return Err(WorktreeError::InvalidInput(
            "Worktree path must live outside the project root. Set VIBEINATOR_HOME outside the repository.".to_owned(),
        ));
    }
    Ok(target)
}

pub fn worktree_branch_for_task(task_id: &str) -> String {
    format!("commander/{}", safe_segment(task_id))
}

pub fn validate_branch_ref(branch: &str) -> Result<String, WorktreeError> {
    let trimmed = branch.trim();
    let valid_chars = !trimmed.is_empty()
        && trimmed.len() <= 128
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'));
    if !valid_chars
        || trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.ends_with(".lock")
    {
        return Err(WorktreeError::InvalidInput(
            "Invalid git branch name.".to_owned(),
        ));
    }
    Ok(trimmed.to_owned())
}

fn s(v: &str) -> String {
    v.to_owned()
}

pub async fn is_git_repository(root_path: &Path) -> bool {
    if !root_path.exists() {
        return false;
    }
    let result = run_git(
        root_path,
        &[s("rev-parse"), s("--is-inside-work-tree")],
        15_000,
        None,
    )
    .await;
    result.status == Some(0) && result.stdout.trim() == "true"
}

pub async fn current_git_branch(root_path: &Path) -> Option<String> {
    let result = run_git(
        root_path,
        &[s("rev-parse"), s("--abbrev-ref"), s("HEAD")],
        15_000,
        None,
    )
    .await;
    if result.status != Some(0) {
        return None;
    }
    let name = result.stdout.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

pub async fn is_worktree_dirty(worktree_path: &Path) -> bool {
    if !worktree_path.exists() {
        return false;
    }
    let result = run_git(
        worktree_path,
        &[s("status"), s("--porcelain")],
        15_000,
        None,
    )
    .await;
    if result.status != Some(0) {
        return true;
    }
    !result.stdout.trim().is_empty()
}

pub struct InspectWorktreeInput<'a> {
    pub task_id: &'a str,
    pub project_root: &'a Path,
    pub worktree_path: Option<&'a str>,
    pub worktree_branch: Option<&'a str>,
    pub worktree_base: Option<&'a str>,
}

pub async fn inspect_task_worktree(input: InspectWorktreeInput<'_>) -> CommanderWorktreeStatus {
    let active = input.worktree_path.is_some();
    let exists = input.worktree_path.is_some_and(|p| Path::new(p).exists());
    let dirty = if exists {
        is_worktree_dirty(Path::new(input.worktree_path.expect("exists"))).await
    } else {
        false
    };
    let head = if exists {
        let res = run_git(
            Path::new(input.worktree_path.expect("exists")),
            &[s("rev-parse"), s("--short"), s("HEAD")],
            15_000,
            None,
        )
        .await;
        let trimmed = res.stdout.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    } else {
        None
    };

    CommanderWorktreeStatus {
        task_id: input.task_id.to_owned(),
        active,
        exists,
        worktree_path: input.worktree_path.map(str::to_owned),
        branch: input.worktree_branch.map(str::to_owned),
        base_branch: input.worktree_base.map(str::to_owned),
        dirty,
        head,
    }
}

pub struct CreateWorktreeInput<'a> {
    pub commander_home: &'a Path,
    pub project_id: &'a str,
    pub task_id: &'a str,
    pub project_root: &'a Path,
    pub existing_path: Option<&'a str>,
    pub existing_branch: Option<&'a str>,
    pub existing_base: Option<&'a str>,
    pub base_branch: Option<&'a str>,
}

pub async fn create_task_worktree(
    input: CreateWorktreeInput<'_>,
) -> Result<CommanderWorktreeStatus, WorktreeError> {
    if !is_git_repository(input.project_root).await {
        return Err(WorktreeError::GitFailed(
            "Project root is not a git repository.".to_owned(),
        ));
    }
    let target_path: PathBuf = match input.existing_path {
        Some(p) => PathBuf::from(p),
        None => worktree_path_for_task(
            input.commander_home,
            input.project_id,
            input.task_id,
            input.project_root,
        )?,
    };
    let target_str = target_path.to_string_lossy().into_owned();
    let branch = input
        .existing_branch
        .map(str::to_owned)
        .unwrap_or_else(|| worktree_branch_for_task(input.task_id));
    let base_branch = match input.base_branch {
        Some(b) => validate_branch_ref(b)?,
        None => match input.existing_base {
            Some(b) => b.to_owned(),
            None => current_git_branch(input.project_root)
                .await
                .unwrap_or_else(|| "HEAD".to_owned()),
        },
    };

    if target_path.exists() {
        if !is_git_repository(&target_path).await {
            return Err(WorktreeError::GitFailed(
                "Target worktree path already exists and is not a git worktree.".to_owned(),
            ));
        }
        return Ok(inspect_task_worktree(InspectWorktreeInput {
            task_id: input.task_id,
            project_root: input.project_root,
            worktree_path: Some(&target_str),
            worktree_branch: Some(&branch),
            worktree_base: Some(&base_branch),
        })
        .await);
    }

    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| WorktreeError::Io(e.to_string()))?;
    }
    let ref_name = format!("refs/heads/{branch}");
    let branch_exists = run_git(
        input.project_root,
        &[s("show-ref"), s("--verify"), s("--quiet"), ref_name],
        15_000,
        None,
    )
    .await
    .status
        == Some(0);

    let add_args = if branch_exists {
        vec![s("worktree"), s("add"), target_str.clone(), branch.clone()]
    } else {
        vec![
            s("worktree"),
            s("add"),
            s("-b"),
            branch.clone(),
            target_str.clone(),
            base_branch.clone(),
        ]
    };
    let added = run_git(input.project_root, &add_args, 15_000, None).await;
    if added.status != Some(0) {
        let msg = if !added.stderr.trim().is_empty() {
            added.stderr.trim().to_owned()
        } else {
            added
                .error
                .unwrap_or_else(|| "Failed to create git worktree.".to_owned())
        };
        return Err(WorktreeError::GitFailed(msg));
    }

    Ok(inspect_task_worktree(InspectWorktreeInput {
        task_id: input.task_id,
        project_root: input.project_root,
        worktree_path: Some(&target_str),
        worktree_branch: Some(&branch),
        worktree_base: Some(&base_branch),
    })
    .await)
}

pub struct RemoveWorktreeInput<'a> {
    pub commander_home: &'a Path,
    pub task_id: &'a str,
    pub project_root: &'a Path,
    pub worktree_path: Option<&'a str>,
    pub worktree_branch: Option<&'a str>,
    pub worktree_base: Option<&'a str>,
    pub dry_run: bool,
    pub force: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveWorktreeResult {
    pub status: CommanderWorktreeStatus,
    pub removed: bool,
    pub dry_run: bool,
    pub message: String,
}

pub async fn remove_task_worktree(
    input: RemoveWorktreeInput<'_>,
) -> Result<RemoveWorktreeResult, WorktreeError> {
    let inspected = if input.force && !input.dry_run {
        CommanderWorktreeStatus {
            task_id: input.task_id.to_owned(),
            active: input.worktree_path.is_some(),
            exists: input.worktree_path.is_some_and(|p| Path::new(p).exists()),
            worktree_path: input.worktree_path.map(str::to_owned),
            branch: input.worktree_branch.map(str::to_owned),
            base_branch: input.worktree_base.map(str::to_owned),
            dirty: false,
            head: None,
        }
    } else {
        inspect_task_worktree(InspectWorktreeInput {
            task_id: input.task_id,
            project_root: input.project_root,
            worktree_path: input.worktree_path,
            worktree_branch: input.worktree_branch,
            worktree_base: input.worktree_base,
        })
        .await
    };

    let Some(wt_path) = inspected.worktree_path.clone() else {
        return Ok(RemoveWorktreeResult {
            status: inspected,
            removed: false,
            dry_run: input.dry_run,
            message: "Task has no worktree to remove.".to_owned(),
        });
    };

    if !inspected.exists {
        if input.dry_run {
            return Ok(RemoveWorktreeResult {
                status: inspected,
                removed: false,
                dry_run: true,
                message:
                    "Dry run: worktree directory is already absent; metadata would be cleared."
                        .to_owned(),
            });
        }
        let _ = run_git(
            input.project_root,
            &[s("worktree"), s("prune")],
            15_000,
            None,
        )
        .await;
        return Ok(RemoveWorktreeResult {
            status: CommanderWorktreeStatus {
                task_id: input.task_id.to_owned(),
                active: false,
                exists: false,
                worktree_path: None,
                branch: None,
                base_branch: None,
                dirty: false,
                head: None,
            },
            removed: true,
            dry_run: false,
            message: "Pruned missing worktree metadata.".to_owned(),
        });
    }

    if inspected.dirty && !input.force {
        return Err(WorktreeError::GitFailed(
            "Refusing to remove dirty worktree with uncommitted or untracked changes. Commit, stash, or discard changes first.".to_owned(),
        ));
    }

    if input.dry_run {
        return Ok(RemoveWorktreeResult {
            status: inspected,
            removed: false,
            dry_run: true,
            message: format!("Dry run: worktree at {wt_path} is clean and can be removed."),
        });
    }

    if input.force && !input.dry_run && !Path::new(&wt_path).join(".git").exists() {
        remove_broken_worktree_dir(
            input.commander_home,
            input.project_root,
            Path::new(&wt_path),
        )
        .await?;
        let _ = run_git(
            input.project_root,
            &[s("worktree"), s("prune")],
            15_000,
            None,
        )
        .await;
        return Ok(RemoveWorktreeResult {
            status: CommanderWorktreeStatus {
                task_id: input.task_id.to_owned(),
                active: false,
                exists: false,
                worktree_path: None,
                branch: None,
                base_branch: None,
                dirty: false,
                head: None,
            },
            removed: true,
            dry_run: false,
            message: format!(
                "Removed leftover worktree directory at {wt_path} and pruned metadata."
            ),
        });
    }

    let args = if input.force {
        vec![s("worktree"), s("remove"), s("--force"), wt_path.clone()]
    } else {
        vec![s("worktree"), s("remove"), wt_path.clone()]
    };
    let removed = run_git(input.project_root, &args, WORKTREE_REMOVE_TIMEOUT_MS, None).await;
    if removed.status != Some(0) {
        let msg = if !removed.stderr.trim().is_empty() {
            removed.stderr.trim().to_owned()
        } else if removed.error.as_deref() == Some("Command timed out.") {
            format!("Timed out removing worktree at {wt_path}.")
        } else {
            removed
                .error
                .unwrap_or_else(|| "Failed to remove git worktree.".to_owned())
        };
        return Err(WorktreeError::GitFailed(msg));
    }

    Ok(RemoveWorktreeResult {
        status: CommanderWorktreeStatus {
            task_id: input.task_id.to_owned(),
            active: false,
            exists: false,
            worktree_path: None,
            branch: None,
            base_branch: None,
            dirty: false,
            head: None,
        },
        removed: true,
        dry_run: false,
        message: format!("Removed worktree at {wt_path}."),
    })
}

/// Removes a partially deleted worktree directory whose `.git` file is already gone.
/// Refuses symlinks, the worktrees root itself, or anything outside `commander_home/worktrees`.
async fn remove_broken_worktree_dir(
    commander_home: &Path,
    project_root: &Path,
    target: &Path,
) -> Result<(), WorktreeError> {
    let meta = std::fs::symlink_metadata(target).map_err(|e| WorktreeError::Io(e.to_string()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(WorktreeError::InvalidInput(
            "Refusing to remove leftover worktree path that is not a real directory.".to_owned(),
        ));
    }
    let worktrees_root = std::fs::canonicalize(commander_home.join("worktrees"))
        .map_err(|e| WorktreeError::Io(e.to_string()))?;
    let canon_target =
        std::fs::canonicalize(target).map_err(|e| WorktreeError::Io(e.to_string()))?;
    let canon_project =
        std::fs::canonicalize(project_root).map_err(|e| WorktreeError::Io(e.to_string()))?;
    if canon_target == worktrees_root || !is_inside(&worktrees_root, &canon_target) {
        return Err(WorktreeError::InvalidInput(
            "Refusing to remove leftover worktree outside Commander worktrees root.".to_owned(),
        ));
    }
    if is_inside(&canon_project, &canon_target) {
        return Err(WorktreeError::InvalidInput(
            "Refusing to remove leftover worktree inside the project root.".to_owned(),
        ));
    }
    let path_to_remove = canon_target;
    tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&path_to_remove))
        .await
        .map_err(|e| WorktreeError::Io(e.to_string()))?
        .map_err(|e| WorktreeError::Io(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn init_temp_repo(repo: &Path) {
        std::fs::create_dir_all(repo).unwrap();
        let r = run_git(repo, &[s("init"), s("-b"), s("main")], 15_000, None).await;
        assert_eq!(r.status, Some(0), "git init failed: {:?}", r);
        let _ = run_git(
            repo,
            &[s("config"), s("user.email"), s("test@example.com")],
            15_000,
            None,
        )
        .await;
        let _ = run_git(
            repo,
            &[s("config"), s("user.name"), s("Commander Test")],
            15_000,
            None,
        )
        .await;
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        let _ = run_git(repo, &[s("add"), s("README.md")], 15_000, None).await;
        let c = run_git(repo, &[s("commit"), s("-m"), s("init")], 15_000, None).await;
        assert_eq!(c.status, Some(0), "git commit failed: {:?}", c);
    }

    #[tokio::test]
    async fn worktree_create_idempotent_dirty_refuse_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let home = dir.path().join("commander-home");
        std::fs::create_dir_all(&home).unwrap();
        init_temp_repo(&repo).await;

        let created = create_task_worktree(CreateWorktreeInput {
            commander_home: &home,
            project_id: "proj-1",
            task_id: "task-1",
            project_root: &repo,
            existing_path: None,
            existing_branch: None,
            existing_base: None,
            base_branch: None,
        })
        .await
        .unwrap();
        assert!(created.active);
        assert!(created.exists);
        assert!(!created.dirty);
        assert_eq!(created.branch.as_deref(), Some("commander/task-1"));
        assert!(created.head.is_some());

        // Idempotent second create
        let created_again = create_task_worktree(CreateWorktreeInput {
            commander_home: &home,
            project_id: "proj-1",
            task_id: "task-1",
            project_root: &repo,
            existing_path: created.worktree_path.as_deref(),
            existing_branch: created.branch.as_deref(),
            existing_base: created.base_branch.as_deref(),
            base_branch: None,
        })
        .await
        .unwrap();
        assert_eq!(created_again.worktree_path, created.worktree_path);

        // Dirty worktree refuses removal
        let wt_dir = PathBuf::from(created.worktree_path.as_ref().unwrap());
        std::fs::write(wt_dir.join("dirty.txt"), "uncommitted\n").unwrap();
        let dirty_err = remove_task_worktree(RemoveWorktreeInput {
            commander_home: &home,
            task_id: "task-1",
            project_root: &repo,
            worktree_path: created.worktree_path.as_deref(),
            worktree_branch: created.branch.as_deref(),
            worktree_base: created.base_branch.as_deref(),
            dry_run: false,
            force: false,
        })
        .await
        .unwrap_err();
        assert!(dirty_err.to_string().contains("dirty worktree"));

        // Clean and dry-run then remove
        std::fs::remove_file(wt_dir.join("dirty.txt")).unwrap();
        let dry = remove_task_worktree(RemoveWorktreeInput {
            commander_home: &home,
            task_id: "task-1",
            project_root: &repo,
            worktree_path: created.worktree_path.as_deref(),
            worktree_branch: created.branch.as_deref(),
            worktree_base: created.base_branch.as_deref(),
            dry_run: true,
            force: false,
        })
        .await
        .unwrap();
        assert!(!dry.removed);
        assert!(dry.dry_run);

        let removed = remove_task_worktree(RemoveWorktreeInput {
            commander_home: &home,
            task_id: "task-1",
            project_root: &repo,
            worktree_path: created.worktree_path.as_deref(),
            worktree_branch: created.branch.as_deref(),
            worktree_base: created.base_branch.as_deref(),
            dry_run: false,
            force: false,
        })
        .await
        .unwrap();
        assert!(removed.removed);
        assert!(!removed.status.active);
        assert!(!wt_dir.exists());
    }

    #[tokio::test]
    async fn worktree_force_remove_discards_dirty_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let home = dir.path().join("commander-home");
        std::fs::create_dir_all(&home).unwrap();
        init_temp_repo(&repo).await;

        let created = create_task_worktree(CreateWorktreeInput {
            commander_home: &home,
            project_id: "proj-1",
            task_id: "task-dirty",
            project_root: &repo,
            existing_path: None,
            existing_branch: None,
            existing_base: None,
            base_branch: None,
        })
        .await
        .unwrap();
        let wt_dir = PathBuf::from(created.worktree_path.as_ref().unwrap());
        std::fs::write(wt_dir.join("dirty.txt"), "uncommitted\n").unwrap();

        let err = remove_task_worktree(RemoveWorktreeInput {
            commander_home: &home,
            task_id: "task-dirty",
            project_root: &repo,
            worktree_path: created.worktree_path.as_deref(),
            worktree_branch: created.branch.as_deref(),
            worktree_base: created.base_branch.as_deref(),
            dry_run: false,
            force: false,
        })
        .await
        .unwrap_err();
        assert!(err.to_string().contains("dirty worktree"));
        assert!(wt_dir.exists());

        let removed = remove_task_worktree(RemoveWorktreeInput {
            commander_home: &home,
            task_id: "task-dirty",
            project_root: &repo,
            worktree_path: created.worktree_path.as_deref(),
            worktree_branch: created.branch.as_deref(),
            worktree_base: created.base_branch.as_deref(),
            dry_run: false,
            force: true,
        })
        .await
        .unwrap();
        assert!(removed.removed);
        assert!(!removed.status.active);
        assert!(!wt_dir.exists());
    }

    #[tokio::test]
    async fn worktree_force_remove_cleans_up_broken_worktree_missing_dot_git() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let home = dir.path().join("commander-home");
        std::fs::create_dir_all(&home).unwrap();
        init_temp_repo(&repo).await;

        let created = create_task_worktree(CreateWorktreeInput {
            commander_home: &home,
            project_id: "proj-1",
            task_id: "task-broken",
            project_root: &repo,
            existing_path: None,
            existing_branch: None,
            existing_base: None,
            base_branch: None,
        })
        .await
        .unwrap();
        let wt_dir = PathBuf::from(created.worktree_path.as_ref().unwrap());
        std::fs::remove_file(wt_dir.join(".git")).unwrap();
        std::fs::write(wt_dir.join("leftover.txt"), "partial\n").unwrap();

        let removed = remove_task_worktree(RemoveWorktreeInput {
            commander_home: &home,
            task_id: "task-broken",
            project_root: &repo,
            worktree_path: created.worktree_path.as_deref(),
            worktree_branch: created.branch.as_deref(),
            worktree_base: created.base_branch.as_deref(),
            dry_run: false,
            force: true,
        })
        .await
        .unwrap();
        assert!(removed.removed);
        assert!(!wt_dir.exists());

        let list = run_git(&repo, &[s("worktree"), s("list")], 15_000, None).await;
        assert_eq!(list.status, Some(0));
        assert!(!list.stdout.contains("task-broken"), "{}", list.stdout);
    }

    #[test]
    fn rejects_invalid_branch_refs_and_in_repo_worktree() {
        assert!(validate_branch_ref("-evil").is_err());
        assert!(validate_branch_ref("foo..bar").is_err());
        assert!(validate_branch_ref("main.lock").is_err());
        assert_eq!(validate_branch_ref("feature/ok-1").unwrap(), "feature/ok-1");

        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let nested_home = repo.join(".commander");
        let err = worktree_path_for_task(&nested_home, "p1", "t1", &repo).unwrap_err();
        assert!(err.to_string().contains("outside the project root"));
    }
}
