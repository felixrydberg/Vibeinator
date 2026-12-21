use crate::credentials::redact_provider_credentials;
use crate::process_runtime::{run_async_command, EnvMap, RunAsyncOptions};
use commander_protocol::{parse_github_repo, GitHubIssue, GitHubRepository, MAX_SAFE_INTEGER};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;

const GH_TIMEOUT_MS: u64 = 8_000;
const CLONE_TIMEOUT_MS: u64 = 600_000;
const MAX_ISSUES_STDOUT: usize = 16 * 1024 * 1024;
const MAX_REPOS_STDOUT: usize = 2 * 1024 * 1024;
const MAX_STDERR: usize = 65_536;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct GitHubError(pub String);

pub async fn list_github_issues(
    repo: &str,
    home: &Path,
    project_root: &Path,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<Vec<GitHubIssue>, GitHubError> {
    list_github_issues_with_env(repo, home, project_root, None, cancel).await
}

pub async fn list_github_issues_with_env(
    repo: &str,
    home: &Path,
    project_root: &Path,
    env: Option<EnvMap>,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<Vec<GitHubIssue>, GitHubError> {
    let name = parse_github_repo(repo).map_err(|e| GitHubError(e.message))?;
    let args = vec![
        "issue".to_owned(),
        "list".to_owned(),
        "--repo".to_owned(),
        format!("github.com/{name}"),
        "--state".to_owned(),
        "open".to_owned(),
        "--limit".to_owned(),
        "200".to_owned(),
        "--json".to_owned(),
        "number,title,body".to_owned(),
    ];
    let opts = RunAsyncOptions {
        cwd: home.to_path_buf(),
        env,
        timeout: Duration::from_millis(GH_TIMEOUT_MS),
        max_stdout_bytes: MAX_ISSUES_STDOUT,
        max_stderr_bytes: MAX_STDERR,
        fail_on_overflow: true,
        own_process_group: true,
        excluded_directories: vec![project_root.to_path_buf()],
        stdin_bytes: None,
    };
    let result = run_async_command("gh", &args, &opts, cancel).await;
    if result.error.is_some() || result.status != Some(0) {
        return Err(GitHubError("GitHub CLI failed".to_owned()));
    }
    let parsed: Value = serde_json::from_str(&result.stdout)
        .map_err(|_| GitHubError("Invalid issue list".to_owned()))?;
    let Some(rows) = parsed.as_array() else {
        return Err(GitHubError("Invalid issue list".to_owned()));
    };
    if rows.len() > 200 {
        return Err(GitHubError("Invalid issue list".to_owned()));
    }
    let mut issues = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(obj) = row.as_object() else {
            return Err(GitHubError("Invalid GitHub issue".to_owned()));
        };
        let Some(number) = obj.get("number").and_then(Value::as_u64) else {
            return Err(GitHubError("Invalid GitHub issue".to_owned()));
        };
        if !(1..=MAX_SAFE_INTEGER).contains(&number) {
            return Err(GitHubError("Invalid GitHub issue".to_owned()));
        }
        let Some(title) = obj.get("title").and_then(Value::as_str) else {
            return Err(GitHubError("Invalid GitHub issue".to_owned()));
        };
        if title.trim().is_empty() {
            return Err(GitHubError("Invalid GitHub issue".to_owned()));
        }
        let Some(body) = obj.get("body").and_then(Value::as_str) else {
            return Err(GitHubError("Invalid GitHub issue".to_owned()));
        };
        issues.push(GitHubIssue {
            number,
            title: redact_provider_credentials(title),
            body: redact_provider_credentials(body),
        });
    }
    Ok(issues)
}

pub async fn list_github_repositories(
    home: &Path,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<Vec<GitHubRepository>, GitHubError> {
    list_github_repositories_with_env(home, None, cancel).await
}

pub async fn list_github_repositories_with_env(
    home: &Path,
    env: Option<EnvMap>,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<Vec<GitHubRepository>, GitHubError> {
    let args = vec![
        "repo".to_owned(),
        "list".to_owned(),
        "--limit".to_owned(),
        "1000".to_owned(),
        "--json".to_owned(),
        "nameWithOwner".to_owned(),
    ];
    let opts = RunAsyncOptions {
        cwd: home.to_path_buf(),
        env,
        timeout: Duration::from_millis(GH_TIMEOUT_MS),
        max_stdout_bytes: MAX_REPOS_STDOUT,
        max_stderr_bytes: MAX_STDERR,
        fail_on_overflow: true,
        own_process_group: true,
        excluded_directories: Vec::new(),
        stdin_bytes: None,
    };
    let result = run_async_command("gh", &args, &opts, cancel).await;
    if result.error.is_some() || result.status != Some(0) {
        return Err(GitHubError("GitHub CLI failed".to_owned()));
    }
    let parsed: Value = serde_json::from_str(&result.stdout)
        .map_err(|_| GitHubError("Invalid repository list".to_owned()))?;
    let Some(rows) = parsed.as_array() else {
        return Err(GitHubError("Invalid repository list".to_owned()));
    };
    if rows.len() > 1000 {
        return Err(GitHubError("Invalid repository list".to_owned()));
    }
    let mut names = HashSet::with_capacity(rows.len());
    let mut repos = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(raw_name) = row
            .as_object()
            .and_then(|o| o.get("nameWithOwner"))
            .and_then(Value::as_str)
        else {
            return Err(GitHubError("Invalid GitHub repository".to_owned()));
        };
        let name_with_owner = parse_github_repo(raw_name).map_err(|e| GitHubError(e.message))?;
        if !names.insert(name_with_owner.clone()) {
            return Err(GitHubError("Duplicate GitHub repository".to_owned()));
        }
        repos.push(GitHubRepository { name_with_owner });
    }
    Ok(repos)
}

pub fn is_empty_or_missing(path: &Path) -> bool {
    match std::fs::read_dir(path) {
        Ok(mut entries) => entries.next().is_none(),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

/// The GitHub repository behind a checkout's `origin` or `upstream` remote.
pub async fn origin_repo(root: &Path) -> Option<String> {
    // Git searches parent folders, so only answer for a checkout's own root.
    if !root.join(".git").exists() {
        return None;
    }
    for remote in ["origin", "upstream"] {
        let args = ["remote", "get-url", remote].map(str::to_owned);
        let result = crate::worktree::run_git(root, &args, 5_000, None).await;
        if result.status != Some(0) {
            continue;
        }
        let url = result.stdout.trim();
        let url = ["git@github.com:", "ssh://git@github.com/"]
            .iter()
            .find_map(|prefix| url.strip_prefix(prefix))
            .or_else(|| url.strip_prefix("https://github.com/"));
        // Other hosts are not GitHub, even when the path looks like owner/name.
        if let Some(repo) = url.and_then(|path| parse_github_repo(path).ok()) {
            return Some(repo);
        }
    }
    None
}

pub async fn clone_github_repository(
    repo: &str,
    home: &Path,
    destination: &Path,
    env: Option<EnvMap>,
    cancel: Option<watch::Receiver<bool>>,
) -> Result<(), GitHubError> {
    let name = parse_github_repo(repo).map_err(|e| GitHubError(e.message))?;
    // Clone beside the destination so a failed or cancelled run leaves nothing that looks usable.
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let mut partial = destination.as_os_str().to_owned();
    partial.push(format!(".commander-clone-{nonce}"));
    let partial = PathBuf::from(partial);
    let args = vec![
        "repo".to_owned(),
        "clone".to_owned(),
        format!("github.com/{name}"),
        partial.to_string_lossy().into_owned(),
    ];
    let opts = RunAsyncOptions {
        cwd: home.to_path_buf(),
        env,
        timeout: Duration::from_millis(CLONE_TIMEOUT_MS),
        max_stdout_bytes: MAX_STDERR,
        max_stderr_bytes: MAX_STDERR,
        // Clone progress can be long; only the exit status matters.
        fail_on_overflow: false,
        own_process_group: true,
        excluded_directories: vec![destination.to_path_buf(), partial.clone()],
        stdin_bytes: None,
    };
    let result = run_async_command("gh", &args, &opts, cancel).await;
    let cloned = result.error.is_none() && result.status == Some(0);
    // remove_dir only succeeds on an empty folder, which rename cannot replace on Windows.
    let _ = std::fs::remove_dir(destination);
    if cloned && std::fs::rename(&partial, destination).is_ok() {
        return Ok(());
    }
    let _ = std::fs::remove_dir_all(&partial);
    Err(GitHubError("GitHub CLI failed".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process_runtime::current_env_map;

    #[cfg(windows)]
    #[tokio::test]
    async fn lists_issues_and_repos_via_fake_gh_cli_with_exact_args() {
        let dir = tempfile::tempdir().unwrap();
        let fake_bin = dir.path().join("fake-bin");
        let home = dir.path().join("home");
        let project = dir.path().join("project");
        std::fs::create_dir_all(&fake_bin).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&project).unwrap();

        let gh_cmd = fake_bin.join("gh.cmd");
        let script = r#"@echo off
if "%~1"=="issue" (
  if not "%~2"=="list" exit /b 1
  if not "%~3"=="--repo" exit /b 1
  if not "%~4"=="github.com/example/demo" exit /b 1
  if not "%~5"=="--state" exit /b 1
  if not "%~6"=="open" exit /b 1
  if not "%~7"=="--limit" exit /b 1
  if not "%~8"=="200" exit /b 1
  if not "%~9"=="--json" exit /b 1
  echo [{"number":42,"title":"Audit log","body":"Bearer secret_abc123"}]
  exit /b 0
)
if "%~2"=="clone" (
  if "%~3"=="github.com/example/broken" (
    mkdir "%~4"
    echo x> "%~4\file"
    exit /b 1
  )
  if not "%~3"=="github.com/example/demo" exit /b 1
  mkdir "%~4"
  echo x> "%~4\file"
  exit /b 0
)
if "%~1"=="repo" (
  echo [{"nameWithOwner":"example/demo"},{"nameWithOwner":"example/other"}]
  exit /b 0
)
exit /b 1
"#;
        std::fs::write(&gh_cmd, script).unwrap();

        let mut env = current_env_map();
        let existing_path = env
            .get("PATH")
            .or_else(|| env.get("Path"))
            .cloned()
            .unwrap_or_default();
        env.remove("Path");
        env.insert(
            "PATH".to_owned(),
            format!("{};{existing_path}", fake_bin.display()),
        );

        let issues = list_github_issues_with_env(
            "https://github.com/example/demo.git",
            &home,
            &project,
            Some(env.clone()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0].number, 42);
        assert_eq!(issues[0].body, "[redacted]");

        let clone = dir.path().join("clone");
        assert!(is_empty_or_missing(&clone));
        clone_github_repository("example/demo", &home, &clone, Some(env.clone()), None)
            .await
            .unwrap();
        assert!(!is_empty_or_missing(&clone));
        let broken = dir.path().join("broken");
        let failed =
            clone_github_repository("example/broken", &home, &broken, Some(env.clone()), None);
        assert!(failed.await.is_err());
        assert!(std::fs::read_dir(dir.path()).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("broken")));

        for args in [
            &["init", "-q"][..],
            &["remote", "add", "origin", "git@github.com:example/demo.git"][..],
        ] {
            let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
            crate::worktree::run_git(&clone, &args, 15_000, None).await;
        }
        assert_eq!(origin_repo(&clone).await.as_deref(), Some("example/demo"));
        assert_eq!(origin_repo(&clone.join("nested")).await, None);

        let repos = list_github_repositories_with_env(&home, Some(env), None)
            .await
            .unwrap();
        assert_eq!(repos.len(), 2);
        assert_eq!(repos[0].name_with_owner, "example/demo");
    }
}
