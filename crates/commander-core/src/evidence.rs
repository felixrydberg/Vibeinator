use crate::credentials::redact_provider_credentials;
use crate::worktree::is_inside;
use commander_protocol::{CommanderArtifactKind, CommanderArtifactSource, CommanderDecisionRow};
use regex::Regex;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredArtifact {
    pub kind: CommanderArtifactKind,
    pub path_or_url: String,
    pub label: String,
    pub source: CommanderArtifactSource,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionLogResult {
    pub source_path: Option<String>,
    pub decisions: Vec<CommanderDecisionRow>,
}

fn pr_url_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"https://(?:github\.com|gitlab\.com)/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/(?:pull|merge_requests)/\d+",
        )
        .expect("valid regex")
    })
}

fn file_token_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"[A-Za-z0-9_./\\-]+\.(?:png|jpg|jpeg|webp|mp4|webm|mov|trace|har|tsv)")
            .expect("valid regex")
    })
}

fn resolve_abs(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

fn relative_slash(root: &Path, full: &Path) -> String {
    full.strip_prefix(root)
        .unwrap_or(full)
        .to_string_lossy()
        .replace('\\', "/")
}

fn classify_path(file_path: &Path) -> Option<CommanderArtifactKind> {
    let name = file_path
        .file_name()?
        .to_string_lossy()
        .to_ascii_lowercase();
    if name == "decisions.tsv" {
        return Some(CommanderArtifactKind::DecisionLog);
    }
    let ext = Path::new(&name)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    match ext.as_str() {
        ".png" | ".jpg" | ".jpeg" | ".webp" => Some(CommanderArtifactKind::Screenshot),
        ".mp4" | ".webm" | ".mov" => Some(CommanderArtifactKind::Video),
        ".trace" | ".har" => Some(CommanderArtifactKind::Trace),
        ".zip" if name.contains("trace") => Some(CommanderArtifactKind::Trace),
        _ => None,
    }
}

fn scan_workspace_artifacts(root: &Path) -> Vec<DiscoveredArtifact> {
    let mut discovered = Vec::new();
    if !root.exists() {
        return discovered;
    }
    let candidate_dirs = [
        root.to_path_buf(),
        root.join("docs"),
        root.join("evidence"),
        root.join("screenshots"),
        root.join(".audit"),
    ];
    let mut seen = HashSet::new();
    for dir in candidate_dirs {
        if !dir.exists() || !is_inside(root, &dir) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
                continue;
            }
            let full_path = resolve_abs(&entry.path());
            let full_str = full_path.to_string_lossy().into_owned();
            if !seen.insert(full_str.clone()) || !is_inside(root, &full_path) {
                continue;
            }
            let Some(kind) = classify_path(&full_path) else {
                continue;
            };
            discovered.push(DiscoveredArtifact {
                kind,
                path_or_url: full_str,
                label: relative_slash(root, &full_path),
                source: CommanderArtifactSource::Workspace,
            });
            if discovered.len() >= 50 {
                return discovered;
            }
        }
    }
    discovered
}

pub fn collect_turn_artifacts(
    execution_root: &Path,
    assistant_text: &str,
    activity_targets: &[String],
) -> Vec<DiscoveredArtifact> {
    let root = resolve_abs(execution_root);
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    let mut add = |item: DiscoveredArtifact| {
        let key = format!("{:?}:{}", item.kind, item.path_or_url);
        if seen.contains(&key) || results.len() >= 60 {
            return;
        }
        seen.insert(key);
        results.push(item);
    };

    for target in activity_targets {
        let p = Path::new(target);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        };
        if !is_inside(&root, &full) || !full.exists() {
            continue;
        }
        let kind = classify_path(&full).unwrap_or(CommanderArtifactKind::File);
        add(DiscoveredArtifact {
            kind,
            path_or_url: full.to_string_lossy().into_owned(),
            label: relative_slash(&root, &full),
            source: CommanderArtifactSource::Activity,
        });
    }

    for m in pr_url_regex().find_iter(assistant_text) {
        let url = m.as_str().to_owned();
        add(DiscoveredArtifact {
            kind: CommanderArtifactKind::PrLink,
            path_or_url: url.clone(),
            label: url,
            source: CommanderArtifactSource::Output,
        });
    }

    for m in file_token_regex().find_iter(assistant_text) {
        let raw = m.as_str();
        let p = Path::new(raw);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            root.join(p)
        };
        if !is_inside(&root, &full) || !full.exists() {
            continue;
        }
        let Some(kind) = classify_path(&full) else {
            continue;
        };
        add(DiscoveredArtifact {
            kind,
            path_or_url: full.to_string_lossy().into_owned(),
            label: relative_slash(&root, &full),
            source: CommanderArtifactSource::Output,
        });
    }

    for item in scan_workspace_artifacts(&root) {
        add(item);
    }
    results
}

pub fn read_decision_log(execution_root: &Path) -> DecisionLogResult {
    let root = resolve_abs(execution_root);
    let candidates = [
        root.join("decisions.tsv"),
        root.join("docs").join("decisions.tsv"),
    ];
    let found = candidates
        .into_iter()
        .find(|c| is_inside(&root, c) && c.exists());
    let Some(found_path) = found else {
        return DecisionLogResult {
            source_path: None,
            decisions: Vec::new(),
        };
    };
    let source_path = Some(found_path.to_string_lossy().into_owned());
    let Ok(raw) = std::fs::read_to_string(&found_path) else {
        return DecisionLogResult {
            source_path,
            decisions: Vec::new(),
        };
    };
    let lines: Vec<&str> = raw.lines().filter(|line| !line.trim().is_empty()).collect();
    if lines.len() <= 1 {
        return DecisionLogResult {
            source_path,
            decisions: Vec::new(),
        };
    }
    let body = &lines[1..];
    let start = body.len().saturating_sub(200);
    let decisions = body[start..]
        .iter()
        .map(|line| {
            let cells: Vec<String> = line
                .split('\t')
                .map(|c| redact_provider_credentials(c.trim()))
                .collect();
            CommanderDecisionRow {
                ts: cells.first().cloned().unwrap_or_default(),
                phase: cells.get(1).cloned().unwrap_or_default(),
                decision: cells.get(2).cloned().unwrap_or_default(),
                why: cells.get(3).cloned().unwrap_or_default(),
                evidence: cells.get(4).cloned().unwrap_or_default(),
                result: cells.get(5).cloned().unwrap_or_default(),
            }
        })
        .collect();
    DecisionLogResult {
        source_path,
        decisions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_artifacts_and_reads_redacted_decision_log() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("screenshots")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("screenshots").join("home.png"), b"png").unwrap();
        std::fs::write(root.join("notes.txt"), "hello").unwrap();
        std::fs::write(
            root.join("docs").join("decisions.tsv"),
            "ts\tphase\tdecision\twhy\tevidence\tresult\n2026-01-01\tverify\tkeep\tBearer secret_12345\tlog\tok\n",
        )
        .unwrap();

        let artifacts = collect_turn_artifacts(
            root,
            "Opened https://github.com/example/demo/pull/99 and captured screenshots/home.png",
            &["notes.txt".to_owned(), "../outside.png".to_owned()],
        );
        assert!(artifacts
            .iter()
            .any(|a| a.kind == CommanderArtifactKind::PrLink
                && a.path_or_url == "https://github.com/example/demo/pull/99"));
        assert!(artifacts
            .iter()
            .any(|a| a.kind == CommanderArtifactKind::Screenshot
                && a.label == "screenshots/home.png"));
        assert!(artifacts
            .iter()
            .any(|a| a.kind == CommanderArtifactKind::File && a.label == "notes.txt"));
        assert!(artifacts.iter().any(
            |a| a.kind == CommanderArtifactKind::DecisionLog && a.label == "docs/decisions.tsv"
        ));

        let log = read_decision_log(root);
        assert!(log.source_path.is_some());
        assert_eq!(log.decisions.len(), 1);
        assert_eq!(log.decisions[0].why, "[redacted]");
    }
}
