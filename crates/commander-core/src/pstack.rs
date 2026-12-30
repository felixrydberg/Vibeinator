use crate::storage::user_home_dir;
use commander_protocol::{ProviderId, ProviderPstackStatus};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct PstackError(pub String);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedPreambleResult {
    pub dispatch_text: String,
    pub preamble: Option<String>,
    pub resolved_path: Option<String>,
}

fn resolve_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

pub fn resolve_user_home(explicit_home: Option<&str>) -> PathBuf {
    let candidate = explicit_home
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("COMMANDER_USER_HOME")
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(user_home_dir);
    resolve_path(&candidate)
}

/// Antigravity's pstack model settings, which its playbooks read before planning.
pub const PSTACK_SETTINGS: &str = ".agents/pstack-models.md";

/// Where providers keep installed skills, relative to the user's home.
pub const SKILL_FOLDERS: &[&str] = &[
    ".agents/skills",
    ".claude/plugins",
    ".claude/skills",
    ".codex/skills",
    ".gemini/config/plugins",
    ".gemini/config/skills",
];

fn candidate_paths_for_provider(provider: ProviderId, user_home: &Path) -> Vec<PathBuf> {
    match provider {
        ProviderId::Antigravity => vec![
            user_home
                .join(".gemini")
                .join("config")
                .join("plugins")
                .join("pstack"),
            user_home
                .join(".gemini")
                .join("config")
                .join("skills")
                .join("poteto-mode"),
        ],
        ProviderId::Claude => vec![
            user_home.join(".claude").join("plugins").join("pstack"),
            user_home
                .join(".claude")
                .join("plugins")
                .join("cache")
                .join("pstack"),
            user_home.join(".claude").join("skills").join("poteto-mode"),
        ],
        ProviderId::Codex => vec![
            user_home.join(".codex").join("skills").join("poteto-mode"),
            user_home.join(".agents").join("skills").join("poteto-mode"),
        ],
    }
}

pub fn detect_pstack_for_provider(
    provider: ProviderId,
    explicit_home: Option<&str>,
) -> ProviderPstackStatus {
    let user_home = resolve_user_home(explicit_home);
    for candidate in candidate_paths_for_provider(provider, &user_home) {
        if candidate.exists() {
            return ProviderPstackStatus {
                installed: true,
                path: Some(resolve_path(&candidate).to_string_lossy().into_owned()),
            };
        }
    }
    ProviderPstackStatus {
        installed: false,
        path: None,
    }
}

pub fn validate_pinned_path(pinned_path: Option<&str>) -> Result<Option<String>, PstackError> {
    let Some(raw) = pinned_path else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.contains(['\0', '\r', '\n']) {
        return Err(PstackError(
            "Pinned path contains invalid control characters.".to_owned(),
        ));
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(PstackError(
            "Pinned path must be an absolute path.".to_owned(),
        ));
    }
    Ok(Some(resolve_path(path).to_string_lossy().into_owned()))
}

pub fn apply_pinned_preamble(
    dispatch_text: &str,
    pinned_instruction: &str,
    pinned_path: Option<&str>,
) -> PinnedPreambleResult {
    let trimmed = pinned_instruction.trim();
    if trimmed.is_empty() {
        return PinnedPreambleResult {
            dispatch_text: dispatch_text.to_owned(),
            preamble: None,
            resolved_path: pinned_path.map(str::to_owned),
        };
    }
    let preamble = match pinned_path {
        Some(path) => trimmed.replace("<pstack>", path),
        None => trimmed.to_owned(),
    };
    PinnedPreambleResult {
        dispatch_text: format!("{preamble}\n\n{dispatch_text}"),
        preamble: Some(preamble),
        resolved_path: pinned_path.map(str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_pstack_validates_path_and_applies_preamble() {
        let dir = tempfile::tempdir().unwrap();
        let home_str = dir.path().to_string_lossy().into_owned();
        assert!(!detect_pstack_for_provider(ProviderId::Codex, Some(&home_str)).installed);

        let codex_skill = dir
            .path()
            .join(".agents")
            .join("skills")
            .join("poteto-mode");
        std::fs::create_dir_all(&codex_skill).unwrap();
        let probe = detect_pstack_for_provider(ProviderId::Codex, Some(&home_str));
        assert!(probe.installed);
        assert_eq!(
            probe.path.as_deref(),
            Some(codex_skill.to_string_lossy().as_ref())
        );

        assert!(validate_pinned_path(Some("relative/path")).is_err());
        assert!(validate_pinned_path(Some("/tmp/bad\npath")).is_err());
        assert_eq!(validate_pinned_path(Some("   ")).unwrap(), None);

        let abs = dir.path().join("pstack");
        let abs_str = abs.to_string_lossy().into_owned();
        assert_eq!(
            validate_pinned_path(Some(&abs_str)).unwrap().as_deref(),
            Some(abs_str.as_str())
        );

        let applied = apply_pinned_preamble("Do work", "Read <pstack>/SKILL.md", Some(&abs_str));
        assert_eq!(
            applied.preamble.as_deref(),
            Some(format!("Read {abs_str}/SKILL.md").as_str())
        );
        assert_eq!(
            applied.dispatch_text,
            format!("Read {abs_str}/SKILL.md\n\nDo work")
        );
    }
}
