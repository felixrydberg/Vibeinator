use crate::pstack::{detect_pstack_for_provider, resolve_user_home};
use crate::worktree::{is_git_repository, is_worktree_dirty};
use commander_protocol::{
    CommanderDoctorCheck, CommanderDoctorStatus, CommanderPermissionProfile, CommanderProject,
    CommanderProjectDoctor, CommanderTask, ProviderId, PROVIDER_IDS,
};
use std::path::Path;

const VERIFY_SKILL_ROOTS: &[&[&str]] = &[
    &[".agents", "skills"],
    &[".claude", "skills"],
    &[".cursor", "skills"],
];

fn find_verify_skills(project_root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for segments in VERIFY_SKILL_ROOTS {
        let mut dir = project_root.to_path_buf();
        for seg in *segments {
            dir.push(seg);
        }
        if !dir.exists() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut names: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let ft = entry.file_type().ok()?;
                if !ft.is_dir() {
                    return None;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.starts_with("verify-") {
                    return None;
                }
                entry.path().join("SKILL.md").exists().then_some(name)
            })
            .collect();
        names.sort();
        for name in names {
            found.push(format!("{}/{name}/SKILL.md", segments.join("/")));
        }
    }
    found
}

/// The repository side of a pstack setup: agent rules and a way to verify the app.
pub(crate) fn repo_has_pstack_setup(root: &Path) -> bool {
    root.join("AGENTS.md").is_file() && !find_verify_skills(root).is_empty()
}

pub async fn run_project_doctor(
    project: &CommanderProject,
    tasks: &[CommanderTask],
    explicit_user_home: Option<&str>,
) -> CommanderProjectDoctor {
    let mut checks = Vec::new();
    let user_home = resolve_user_home(explicit_user_home);
    let user_home_str = user_home.to_string_lossy().into_owned();
    let project_root = Path::new(&project.root_path);

    for &provider in PROVIDER_IDS {
        let pstack = detect_pstack_for_provider(provider, Some(&user_home_str));
        let fix = if pstack.installed {
            None
        } else {
            Some(match provider {
                ProviderId::Antigravity => {
                    "Install pstack into ~/.gemini/config/plugins/pstack (e.g. agy plugin install https://github.com/backnotprop/pstack).".to_owned()
                }
                ProviderId::Claude => {
                    "Install pstack into ~/.claude/plugins/pstack or ~/.claude/skills/poteto-mode.".to_owned()
                }
                ProviderId::Codex => {
                    "Install pstack skills into ~/.codex/skills/poteto-mode or ~/.agents/skills/poteto-mode.".to_owned()
                }
            })
        };
        let detail = if pstack.installed {
            format!(
                "pstack found for {} at {}",
                provider.as_str(),
                pstack.path.as_deref().unwrap_or("")
            )
        } else {
            format!("pstack is not installed for {}.", provider.as_str())
        };
        checks.push(CommanderDoctorCheck {
            id: format!("pstack.{}", provider.as_str()),
            status: if pstack.installed {
                CommanderDoctorStatus::Ok
            } else {
                CommanderDoctorStatus::Missing
            },
            detail,
            fix,
        });
    }

    let agents_md = project_root.join("AGENTS.md");
    let has_agents_md = agents_md.exists();
    checks.push(CommanderDoctorCheck {
        id: "repo.agents-md".to_owned(),
        status: if has_agents_md {
            CommanderDoctorStatus::Ok
        } else {
            CommanderDoctorStatus::Missing
        },
        detail: if has_agents_md {
            format!("AGENTS.md present at {}", agents_md.display())
        } else {
            "AGENTS.md is missing from the project root.".to_owned()
        },
        fix: (!has_agents_md).then(|| {
            "Add an AGENTS.md file at the project root documenting repo rules, verification commands, and boundaries.".to_owned()
        }),
    });

    let verify_skills = find_verify_skills(project_root);
    let has_verify = !verify_skills.is_empty();
    checks.push(CommanderDoctorCheck {
        id: "repo.verify-skill".to_owned(),
        status: if has_verify {
            CommanderDoctorStatus::Ok
        } else {
            CommanderDoctorStatus::Missing
        },
        detail: if has_verify {
            format!("Found verification skill(s): {}", verify_skills.join(", "))
        } else {
            "No verify-<app> skill found under .agents/skills, .claude/skills, or .cursor/skills."
                .to_owned()
        },
        fix: (!has_verify).then(|| {
            "Create a verification skill under .agents/skills/verify-<app>/SKILL.md (e.g. run /create-verification-skill).".to_owned()
        }),
    });

    let is_git = is_git_repository(project_root).await;
    let root_dirty = if is_git {
        is_worktree_dirty(project_root).await
    } else {
        false
    };
    let worktree_tasks: Vec<&CommanderTask> =
        tasks.iter().filter(|t| t.worktree_path.is_some()).collect();
    let mut dirty_worktrees = 0usize;
    for task in &worktree_tasks {
        if let Some(wt) = task.worktree_path.as_deref() {
            if is_worktree_dirty(Path::new(wt)).await {
                dirty_worktrees += 1;
            }
        }
    }
    checks.push(CommanderDoctorCheck {
        id: "git.worktree".to_owned(),
        status: if !is_git {
            CommanderDoctorStatus::Missing
        } else if root_dirty || dirty_worktrees > 0 {
            CommanderDoctorStatus::Warn
        } else {
            CommanderDoctorStatus::Ok
        },
        detail: if !is_git {
            "Project root is not a git repository.".to_owned()
        } else {
            format!(
                "Git repository detected (root {}, {} task worktree(s), {} dirty).",
                if root_dirty { "dirty" } else { "clean" },
                worktree_tasks.len(),
                dirty_worktrees,
            )
        },
        fix: if !is_git {
            Some("Initialize git in the project root (git init) to enable worktree-backed parallel tasks.".to_owned())
        } else if root_dirty || dirty_worktrees > 0 {
            Some("Commit or stash uncommitted changes in dirty worktrees before running parallel or cleanup operations.".to_owned())
        } else {
            None
        },
    });

    let write_tasks = tasks
        .iter()
        .filter(|t| t.permission_profile != CommanderPermissionProfile::ReadOnly)
        .count();
    let read_only_tasks = tasks.len() - write_tasks;
    checks.push(CommanderDoctorCheck {
        id: "commander.permission-profile".to_owned(),
        status: if write_tasks > 0 {
            CommanderDoctorStatus::Ok
        } else {
            CommanderDoctorStatus::Warn
        },
        detail: format!(
            "New tasks default to read-only. Current tasks: {write_tasks} auto or workspace-write, {read_only_tasks} read-only."
        ),
        fix: (write_tasks == 0).then(|| {
            "Pass --permission-profile auto or workspace-write on tasks that should edit files and run verification commands.".to_owned()
        }),
    });

    let models_file = user_home.join(".agents").join("pstack-models.md");
    let has_models_file = models_file.exists();
    checks.push(CommanderDoctorCheck {
        id: "pstack.models-config".to_owned(),
        status: if has_models_file {
            CommanderDoctorStatus::Ok
        } else {
            CommanderDoctorStatus::Missing
        },
        detail: if has_models_file {
            format!("Found pstack model configuration at {}", models_file.display())
        } else {
            format!("Missing {}.", models_file.display())
        },
        fix: (!has_models_file).then(|| {
            "Run /setup-pstack to generate ~/.agents/pstack-models.md with per-role model and budget settings.".to_owned()
        }),
    });

    let ready = checks.iter().all(|c| c.status == CommanderDoctorStatus::Ok);
    CommanderProjectDoctor {
        project_id: project.id.clone(),
        root_path: project.root_path.clone(),
        ready,
        checks,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn repo_setup_needs_agents_md_and_verify_skill() {
        let dir = tempfile::tempdir().unwrap();
        let skill = dir.path().join(".agents/skills/verify-app");
        std::fs::create_dir_all(&skill).unwrap();
        std::fs::write(skill.join("SKILL.md"), "").unwrap();
        assert!(!super::repo_has_pstack_setup(dir.path()));
        std::fs::write(dir.path().join("AGENTS.md"), "").unwrap();
        assert!(super::repo_has_pstack_setup(dir.path()));
    }

    use super::*;
    use crate::worktree::run_git;
    use commander_protocol::{CommanderTaskKind, CommanderTaskStatus};

    #[tokio::test]
    async fn reports_missing_and_ready_checks() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let user_home = dir.path().join("user-home");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&user_home).unwrap();

        let project = CommanderProject {
            pstack_enabled: false,
            github_repo: None,
            id: "p1".to_owned(),
            root_path: repo.to_string_lossy().into_owned(),
            name: "Demo".to_owned(),
            objective: String::new(),
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            updated_at: "2026-01-01T00:00:00Z".to_owned(),
        };

        let initial = run_project_doctor(&project, &[], Some(&user_home.to_string_lossy())).await;
        assert!(!initial.ready);
        assert_eq!(initial.checks.len(), 8);

        // Satisfy every check
        std::fs::create_dir_all(user_home.join(".agents").join("skills").join("poteto-mode"))
            .unwrap();
        std::fs::create_dir_all(user_home.join(".claude").join("plugins").join("pstack")).unwrap();
        std::fs::create_dir_all(
            user_home
                .join(".gemini")
                .join("config")
                .join("plugins")
                .join("pstack"),
        )
        .unwrap();
        std::fs::write(
            user_home.join(".agents").join("pstack-models.md"),
            "# defaults: 3\n",
        )
        .unwrap();
        std::fs::write(repo.join("AGENTS.md"), "# Rules\n").unwrap();
        std::fs::create_dir_all(repo.join(".agents").join("skills").join("verify-app")).unwrap();
        std::fs::write(
            repo.join(".agents")
                .join("skills")
                .join("verify-app")
                .join("SKILL.md"),
            "# Verify\n",
        )
        .unwrap();
        let _ = run_git(
            &repo,
            &["init".to_owned(), "-b".to_owned(), "main".to_owned()],
            15_000,
            None,
        )
        .await;
        let _ = run_git(
            &repo,
            &[
                "config".to_owned(),
                "user.email".to_owned(),
                "a@b.c".to_owned(),
            ],
            15_000,
            None,
        )
        .await;
        let _ = run_git(
            &repo,
            &[
                "config".to_owned(),
                "user.name".to_owned(),
                "Test".to_owned(),
            ],
            15_000,
            None,
        )
        .await;
        let _ = run_git(&repo, &["add".to_owned(), ".".to_owned()], 15_000, None).await;
        let _ = run_git(
            &repo,
            &["commit".to_owned(), "-m".to_owned(), "init".to_owned()],
            15_000,
            None,
        )
        .await;

        let write_task = CommanderTask {
            archived_at: None,
            unread: false,
            id: "t1".to_owned(),
            project_id: "p1".to_owned(),
            title: "Write task".to_owned(),
            objective: String::new(),
            finish_condition: String::new(),
            status: CommanderTaskStatus::Open,
            kind: CommanderTaskKind::Standard,
            permission_profile: CommanderPermissionProfile::WorkspaceWrite,
            pinned_instruction: String::new(),
            pinned_path: None,
            worktree_path: None,
            worktree_branch: None,
            worktree_base: None,
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            updated_at: "2026-01-01T00:00:00Z".to_owned(),
            completed_at: None,
        };

        let ready_report =
            run_project_doctor(&project, &[write_task], Some(&user_home.to_string_lossy())).await;
        assert!(ready_report.ready, "checks: {:?}", ready_report.checks);
    }
}
