use crate::credentials::redact_provider_credentials;
use crate::process_runtime::{current_env_map, EnvMap};
use crate::worktree::{run_git, run_git_with_stdin, GitCommandResult};
use commander_protocol::{CommanderGitDiff, CommanderGitFileChange, CommanderGitSummary};
use regex::Regex;
use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;

const MAX_FILES: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct GitSummaryError(pub String);

fn filter_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^filter\.[\w.-]+\.(clean|process)$").expect("valid regex"))
}

fn sha_hex_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-f0-9]{40,64}$").expect("valid regex"))
}

pub fn safe_path(path: &str) -> bool {
    if path.len() > 4096 {
        return false;
    }
    if path
        .chars()
        .any(|c| c.is_control() || c == '\\' || c == ':' || c == '\u{FFFD}')
    {
        return false;
    }
    if path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return false;
    }
    redact_provider_credentials(path) == path
}

fn parse_numstat_record(record: &str) -> Option<(&str, &str, &str)> {
    let (added, rest) = record.split_once('\t')?;
    let (removed, path) = rest.split_once('\t')?;
    let valid_count =
        |v: &str| v == "-" || (!v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()));
    if valid_count(added) && valid_count(removed) && !path.is_empty() {
        Some((added, removed, path))
    } else {
        None
    }
}

struct GitRepositoryContext {
    cwd: std::path::PathBuf,
    env: EnvMap,
    options: Vec<String>,
    base: String,
}

impl GitRepositoryContext {
    async fn open(cwd: &Path) -> Result<Self, GitSummaryError> {
        let unavailable = || GitSummaryError("Git changes unavailable.".to_owned());
        if !cwd.is_absolute() {
            return Err(unavailable());
        }
        let mut env: EnvMap = current_env_map()
            .into_iter()
            .filter(|(k, _)| !k.to_ascii_uppercase().starts_with("GIT_"))
            .collect();
        env.insert("GIT_ALLOW_PROTOCOL".to_owned(), String::new());
        env.insert("GIT_NO_LAZY_FETCH".to_owned(), "1".to_owned());

        let mut options = vec![
            "--no-pager".to_owned(),
            "--no-optional-locks".to_owned(),
            "--literal-pathspecs".to_owned(),
            "-c".to_owned(),
            "core.fsmonitor=false".to_owned(),
        ];

        let run_raw =
            |opts: &[String], args: &[&str], allow_missing: bool, stdin: Option<Vec<u8>>| {
                let mut full = opts.to_vec();
                full.extend(args.iter().map(|s| (*s).to_owned()));
                let env_clone = env.clone();
                let cwd_buf = cwd.to_path_buf();
                async move {
                    let res =
                        run_git_with_stdin(&cwd_buf, &full, 5_000, Some(env_clone), stdin).await;
                    if res.status != Some(0) && !(allow_missing && res.status == Some(1)) {
                        Err(GitSummaryError("Git changes unavailable.".to_owned()))
                    } else {
                        Ok(res)
                    }
                }
            };

        let head = run_raw(
            &options,
            &[
                "rev-parse",
                "--is-inside-work-tree",
                "--verify",
                "--quiet",
                "HEAD",
            ],
            true,
            None,
        )
        .await?;
        let head_norm = head.stdout.replace("\r\n", "\n");
        if !head_norm.starts_with("true\n") {
            return Err(unavailable());
        }

        let filters = run_raw(
            &options,
            &[
                "config",
                "-z",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|process)$",
            ],
            true,
            None,
        )
        .await?;
        if filters.stdout_truncated {
            return Err(unavailable());
        }

        let mut seen_filters = HashSet::new();
        for key in filters.stdout.split('\0').filter(|k| !k.is_empty()) {
            if !seen_filters.insert(key.to_owned()) {
                continue;
            }
            if !filter_key_regex().is_match(key) {
                return Err(unavailable());
            }
            let dot = key.rfind('.').ok_or_else(unavailable)?;
            options.push("-c".to_owned());
            options.push(format!("{key}="));
            options.push("-c".to_owned());
            options.push(format!("{}.required=false", &key[..dot]));
        }

        let base = if head.status == Some(0) {
            head_norm
                .trim()
                .split('\n')
                .nth(1)
                .map(str::trim)
                .unwrap_or("")
                .to_owned()
        } else {
            run_raw(
                &options,
                &["hash-object", "-t", "tree", "--stdin"],
                false,
                Some(Vec::new()),
            )
            .await?
            .stdout
            .trim()
            .to_owned()
        };
        if !sha_hex_regex().is_match(&base) {
            return Err(unavailable());
        }

        Ok(Self {
            cwd: cwd.to_path_buf(),
            env,
            options,
            base,
        })
    }

    async fn git(
        &self,
        args: &[&str],
        allow_missing: bool,
    ) -> Result<GitCommandResult, GitSummaryError> {
        let mut full = self.options.clone();
        full.extend(args.iter().map(|s| (*s).to_owned()));
        let res = run_git(&self.cwd, &full, 5_000, Some(self.env.clone())).await;
        if res.status != Some(0) && !(allow_missing && res.status == Some(1)) {
            Err(GitSummaryError("Git changes unavailable.".to_owned()))
        } else {
            Ok(res)
        }
    }

    async fn diff(&self, path: Option<&str>) -> Result<GitCommandResult, GitSummaryError> {
        let mut args = vec![
            "diff",
            "--relative",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--ignore-submodules=all",
            "--numstat",
            "-z",
        ];
        if path.is_some() {
            args.push("--patch");
        }
        args.push(&self.base);
        args.push("--");
        args.push(path.unwrap_or("."));
        self.git(&args, false).await
    }
}

pub async fn git_summary(cwd: &Path) -> CommanderGitSummary {
    let Ok(repo) = GitRepositoryContext::open(cwd).await else {
        return CommanderGitSummary::Unavailable;
    };

    let (branch_res, tracked_res, untracked_res) = tokio::join!(
        repo.git(&["symbolic-ref", "--quiet", "--short", "HEAD"], true),
        repo.diff(None),
        repo.git(
            &[
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                "."
            ],
            false
        ),
    );

    let (Ok(branch), Ok(tracked), Ok(untracked)) = (branch_res, tracked_res, untracked_res) else {
        return CommanderGitSummary::Unavailable;
    };

    let mut files = Vec::new();
    let mut truncated = tracked.stdout_truncated || untracked.stdout_truncated;
    let mut paths = HashSet::new();

    for (is_tracked, output) in [(true, &tracked), (false, &untracked)] {
        let parts: Vec<&str> = output.stdout.split('\0').collect();
        let records = if parts.len() > 1 {
            &parts[..parts.len() - 1]
        } else {
            &[][..]
        };
        for &record in records {
            if files.len() == MAX_FILES {
                truncated = true;
                break;
            }
            let stats = if is_tracked {
                parse_numstat_record(record)
            } else {
                None
            };
            let path = stats.map(|(_, _, p)| p).unwrap_or(record);
            if (is_tracked && stats.is_none()) || !safe_path(path) {
                truncated = true;
                continue;
            }
            if !paths.insert(path.to_owned()) {
                continue;
            }
            let added = stats.and_then(|(a, _, _)| if a == "-" { None } else { a.parse().ok() });
            let removed = stats.and_then(|(_, r, _)| if r == "-" { None } else { r.parse().ok() });
            files.push(CommanderGitFileChange {
                path: path.to_owned(),
                added,
                removed,
                untracked: !is_tracked,
            });
        }
    }

    let branch_name = redact_provider_credentials(branch.stdout.trim());
    CommanderGitSummary::Available {
        branch: (!branch_name.is_empty()).then_some(branch_name),
        files,
        truncated,
    }
}

pub async fn git_diff(cwd: &Path, path: &str) -> Result<CommanderGitDiff, GitSummaryError> {
    let unavailable = || GitSummaryError("Git diff unavailable for this path.".to_owned());
    if !safe_path(path) {
        return Err(unavailable());
    }
    let repo = GitRepositoryContext::open(cwd)
        .await
        .map_err(|_| unavailable())?;
    let diff_out = repo.diff(Some(path)).await.map_err(|_| unavailable())?;
    let end = diff_out.stdout.find("\0\0").ok_or_else(unavailable)?;
    let (_, _, matched_path) =
        parse_numstat_record(&diff_out.stdout[..end]).ok_or_else(unavailable)?;
    if matched_path != path {
        return Err(unavailable());
    }
    let raw_patch = &diff_out.stdout[end + 2..];
    let bounded_patch = if diff_out.stdout_truncated {
        match raw_patch.rfind('\n') {
            Some(pos) => &raw_patch[..=pos],
            None => "",
        }
    } else {
        raw_patch
    };
    let cleaned: String = bounded_patch
        .chars()
        .filter(|&c| c == '\n' || c == '\t' || !c.is_control())
        .collect();
    Ok(CommanderGitDiff {
        path: path.to_owned(),
        patch: redact_provider_credentials(&cleaned),
        truncated: diff_out.stdout_truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn summarizes_unborn_repo_tracked_untracked_and_diffs_with_redaction() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();

        let init = run_git(
            &repo,
            &["init".to_owned(), "-b".to_owned(), "smoke".to_owned()],
            15_000,
            None,
        )
        .await;
        assert_eq!(init.status, Some(0));

        // Unborn HEAD with staged + untracked files
        std::fs::write(repo.join("notes.txt"), "hello\nBearer secret_token_12345\n").unwrap();
        std::fs::write(repo.join("untracked.txt"), "new file\n").unwrap();
        let add = run_git(
            &repo,
            &["add".to_owned(), "notes.txt".to_owned()],
            15_000,
            None,
        )
        .await;
        assert_eq!(add.status, Some(0));

        let summary = git_summary(&repo).await;
        match summary {
            CommanderGitSummary::Available {
                branch,
                files,
                truncated,
            } => {
                assert_eq!(branch.as_deref(), Some("smoke"));
                assert!(!truncated);
                assert_eq!(files.len(), 2);
                let tracked = files.iter().find(|f| f.path == "notes.txt").unwrap();
                assert_eq!(tracked.added, Some(2));
                assert_eq!(tracked.removed, Some(0));
                assert!(!tracked.untracked);
                let untracked = files.iter().find(|f| f.path == "untracked.txt").unwrap();
                assert!(untracked.untracked);
            }
            CommanderGitSummary::Unavailable => panic!("expected available git summary"),
        }

        let diff = git_diff(&repo, "notes.txt").await.unwrap();
        assert_eq!(diff.path, "notes.txt");
        assert!(diff.patch.contains("[redacted]"));
        assert!(!diff.patch.contains("secret_token_12345"));

        // Non-repo returns Unavailable
        let plain = dir.path().join("not-a-repo");
        std::fs::create_dir_all(&plain).unwrap();
        assert_eq!(git_summary(&plain).await, CommanderGitSummary::Unavailable);
    }

    #[test]
    fn rejects_unsafe_paths() {
        assert!(!safe_path("../escape"));
        assert!(!safe_path("a\\b"));
        assert!(!safe_path("C:foo"));
        assert!(!safe_path("a/./b"));
        assert!(!safe_path("Bearer secret_token"));
        assert!(safe_path("crates/commander-core/src/lib.rs"));
    }
}
