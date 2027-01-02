//! Workflow regression tests ported from apps/commander/src/workflows.test.ts.
use super::*;
use std::collections::HashSet;
use tempfile::TempDir;

/// Fixture providers shared by every workflow case. `mode` decides how a Claude implementation
/// turn (the only workspace-write Claude run) fails and what quota the fallbacks report.
fn providers(mode: &'static str) -> Arc<Fixture> {
    Arc::new(Fixture {
        probe: Box::new(|p| {
            let mut v = probe(p);
            v["models"] = json!(["alpha", "other"]);
            v
        }),
        usage: Box::new(move |p| {
            let fallback = p == ProviderId::Antigravity;
            let windows = match mode {
                "stale" => json!([]),
                "unavailable" if fallback => json!([{"label":"Account","usedPercent":100}]),
                // Valid ISO date, but not RFC 3339: the reset cannot be verified, so Rust refuses
                // the fallback. TS Date.parse accepted it (deliberate fail-closed divergence).
                "date-only-reset" if fallback => {
                    json!([{"label":"Account","usedPercent":10,"resetsAt":"2999-01-01"}])
                }
                _ => json!([{"label":"Account","usedPercent":10}]),
            };
            json!({"provider":p,"supported":mode!="stale","observedAt":now(),"windows":windows})
        }),
        ..Fixture::with(move |c, _, e| {
            let session = (mode != "no-session").then(|| {
                c.session_id
                    .clone()
                    .unwrap_or_else(|| format!("session-{}", c.n))
            });
            let fail = !matches!(mode, "success" | "no-session")
                && c.permission == Permission::Auto
                && c.provider == ProviderId::Claude;
            if fail && mode == "uncertain" {
                return finished(
                    c,
                    json!({"outcome":"uncertain","evidence":"missing_terminal_record"}),
                );
            }
            if fail && mode == "cancelled" {
                return finished(c, json!({"outcome":"cancelled","evidence":"signal"}));
            }
            if let Some(session) = &session {
                emit(e, json!({"type":"session","sessionId":session})).unwrap();
            }
            let text = if fail {
                "Completed: schema\nRemaining: tests".to_owned()
            } else {
                format!("Proposal {} for {}", c.n, c.provider)
            };
            emit(e, json!({"type":"text_delta","text":text})).unwrap();
            let usage = json!({"inputTokens":10,"cachedInputTokens":6,"outputTokens":4});
            let status = if fail { "error" } else { "success" };
            emit(e, json!({"type":"result","status":status,"usage":usage})).unwrap();
            let mut result = json!({"sessionId":session,"exitCode":i32::from(fail),
                "outcome":if fail {"failed"} else {"completed"},"evidence":"provider_result"});
            if fail && mode != "failure" {
                result["quotaExhausted"] = json!(true);
            }
            finished(c, result)
        })
    })
}

struct Case {
    // Declared first so the database closes before its temporary home is removed.
    c: Arc<Commander>,
    api: Arc<Fixture>,
    seen: Arc<Mutex<Vec<Value>>>,
    /// Set whenever a turn finishes; a dispatch that uses it as its cancel flag stops there.
    stop_on_finish: Arc<AtomicBool>,
    project: String,
    start: Value,
    implement: Value,
    win: Value,
    home: TempDir,
    _root: TempDir,
}

impl Case {
    fn open(
        home: &Path,
        api: &Arc<Fixture>,
        seen: &Arc<Mutex<Vec<Value>>>,
        stop: &Arc<AtomicBool>,
    ) -> Arc<Commander> {
        let (seen, stop) = (seen.clone(), stop.clone());
        open_with(home, api, Arc::new(NativeContext), move |_, e| {
            if e["type"] == "turn.finished" {
                stop.store(true, Ordering::Release);
            }
            seen.lock().unwrap().push(e.clone());
        })
    }
    fn restart(&mut self) {
        self.c = Self::open(
            self.home.path(),
            &self.api,
            &self.seen,
            &self.stop_on_finish,
        );
    }
    fn send(&self, command: Value) -> Value {
        send(&self.c, command)
    }
    fn send_as(&self, request: &str, command: Value) -> Value {
        send_as(&self.c, request, command, &flag())
    }
    fn calls(&self) -> Vec<Call> {
        self.api.calls()
    }
}

fn git(root: &Path, args: &[&str]) {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let out = block_on(run_git(root, &args, 10000, None));
    assert_eq!(out.status, Some(0), "git {args:?}: {}", out.stderr);
}

fn setup(mode: &'static str, tier: u8, worktrees: bool) -> Case {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    if worktrees {
        git(root.path(), &["init", "-b", "main"]);
        git(
            root.path(),
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-m",
                "fixture",
            ],
        );
    }
    let api = providers(mode);
    let (seen, stop_on_finish) = (Arc::default(), flag());
    let c = Case::open(home.path(), &api, &seen, &stop_on_finish);
    let created = send_as(
        &c,
        "repo",
        json!({"type":"projects.create","rootPath":root.path()}),
        &flag(),
    );
    let project = ok(created)["project"]["id"].as_str().unwrap().to_owned();
    let start = json!({"type":"workflows.plan","kind":"feature","projectId":project,"tier":tier,
        "planners":[{"provider":"codex"},{"provider":"claude","model":"alpha"}],
        "title":"Add audit trail","objective":"Track changes","pstack":true,
        "useWorktrees":worktrees,"pinnedInstruction":"Stay focused."});
    seen.lock().unwrap().clear();
    let planned = ok(send_as(&c, "make-plans", start.clone(), &flag()));
    let requests: HashSet<_> = seen
        .lock()
        .unwrap()
        .iter()
        .map(|e| e["requestId"].clone())
        .collect();
    assert_eq!(requests, HashSet::from([json!("make-plans")]));
    let workflow = &planned["workflow"];
    assert_eq!(workflow["phase"], "compare");
    let calls = api.calls();
    assert_eq!(calls.len(), 2, "{workflow}");
    assert!(calls.iter().all(|c| c.permission == Permission::ReadOnly
        && c.read_only
        && c.prompt.contains("multiphase")
        && c.prompt.contains("pstack")));
    let win = workflow["plans"][1].clone();
    assert_eq!(win["canResume"], mode != "no-session");
    assert_eq!(
        (&win["totalTokens"], &win["cachedInputTokens"]),
        (&json!(14), &json!(6))
    );
    if worktrees {
        assert!(
            win["text"].as_str().unwrap().contains("for claude"),
            "{win}"
        );
    } else {
        assert_eq!(win["text"], "Proposal 2 for claude");
    }
    let implement = json!({"type":"workflows.implement","taskId":planned["task"]["id"],
        "planTurnId":win["turnId"],"implementer":{"provider":"claude","model":"alpha"},
        "allowWorkspaceWrite":true,"fallbacks":[{"provider":"antigravity","model":"other"}]});
    Case {
        c,
        api,
        seen,
        stop_on_finish,
        project,
        start,
        implement,
        win,
        home,
        _root: root,
    }
}

#[test]
fn keeps_the_original_github_issue_for_planners_and_synthesis_after_restart_and_relink() {
    let mut case = setup("success", 2, false);
    assert!(!case.calls()[0].prompt.contains("https://github.com/"));
    let issue = json!({"repo":"example/desktop","number":42});
    let mut linked = case.start.clone();
    for (key, value) in [
        ("kind", json!("bug")),
        ("title", json!("Edited title")),
        ("objective", json!("Edited brief")),
        ("githubIssue", issue.clone()),
    ] {
        linked[key] = value;
    }
    let link = |case: &Case, repo: &str| {
        ok(case.send(json!({"type":"projects.update","projectId":case.project,"githubRepo":repo})))
    };
    link(&case, "example/desktop");
    let planned = ok(case.send_as("linked-plans", linked.clone()));
    assert_eq!(planned["workflow"]["githubIssue"], issue);
    case.restart();
    link(&case, "example/other");
    let replayed = ok(case.send_as("linked-plans", linked.clone()));
    assert_eq!(replayed["workflow"]["githubIssue"], issue);
    assert_eq!(code(&case.send(linked)), "ISSUE_REPOSITORY_CHANGED");
    ok(case.send(
        json!({"type":"workflows.synthesize","taskId":planned["task"]["id"],
        "judge":{"provider":"claude"}}),
    ));
    let calls = case.calls();
    assert_eq!(calls.len(), 5);
    for call in &calls[2..] {
        for needle in [
            "pstack Bug fix",
            "example/desktop#42",
            "https://github.com/example/desktop/issues/42",
            "Edited title",
            "Edited brief",
        ] {
            assert!(call.prompt.contains(needle), "{needle}: {}", call.prompt);
        }
    }
}

#[test]
fn hands_off_instead_of_resuming_a_planner_that_ran_in_another_environment() {
    let case = setup("success", 2, false);
    sql(case.home.path())
        .execute(
            "UPDATE turns SET metadata_json=json_set(metadata_json,'$.sandboxId','gone') WHERE id=?",
            [case.win["turnId"].as_str().unwrap()],
        )
        .unwrap();
    let result = ok(case.send(case.implement.clone()));
    assert_eq!(result["workflow"]["phase"], "implemented");
    let calls = case.calls();
    assert_eq!(calls[2].session_id, None);
    assert!(calls[2].prompt.contains(case.win["text"].as_str().unwrap()));
}

#[test]
fn resumes_the_winning_planner_across_restart_without_resending_the_plan_or_promoting_permissions()
{
    let mut case = setup("success", 2, false);
    let text = case.win["text"].as_str().unwrap().to_owned();
    case.restart();
    ok(case.send_as("make-plans", case.start.clone()));
    let result = ok(case.send_as("approve", case.implement.clone()));
    assert_eq!(result["workflow"]["phase"], "implemented");
    assert_eq!(result["task"]["id"], case.win["taskId"]);
    assert_eq!(result["task"]["permissionProfile"], "read-only");
    let calls = case.calls();
    assert_eq!(calls[2].session_id.as_deref(), Some("session-2"));
    assert_eq!(calls[2].permission, Permission::Auto);
    assert_eq!(calls[2].model.as_deref(), Some("alpha"));
    assert_eq!(calls[2].cwd, calls[1].cwd);
    assert!(!calls[2].prompt.contains(&text));
    case.restart();
    ok(case.send_as("approve", case.implement.clone()));
    assert_eq!(case.calls().len(), 3);
    let tasks = ok(case.send(json!({"type":"tasks.list","projectId":case.project})));
    let ids: Vec<_> = tasks["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| &t["id"])
        .collect();
    assert_eq!(ids, [&case.win["taskId"]]);
    let task = ok(case.send(json!({"type":"tasks.get","taskId":case.win["taskId"]})));
    assert_eq!(
        (
            &task["tokenUsage"]["totalTokens"],
            &task["tokenUsage"]["reportedTurns"]
        ),
        (&json!(42), &json!(3))
    );
    assert_eq!(task["workflow"]["phase"], "implemented");
    let review = ok(case.send(
        json!({"type":"workflows.verify","taskId":case.win["taskId"],
        "verifier":{"provider":"codex"}}),
    ));
    assert_eq!(review["workflow"]["phase"], "reviewed");
    let verifier = &case.calls()[3];
    assert_eq!(
        (verifier.permission, verifier.read_only),
        (Permission::ReadOnly, true)
    );
    assert_eq!(verifier.session_id, None);
    assert!(verifier.prompt.contains(&text));
}

#[test]
fn hands_the_selected_proposal_to_a_different_model() {
    for provider in ["claude", "antigravity"] {
        let case = setup("success", 2, false);
        let mut implement = case.implement.clone();
        implement["implementer"] = json!({"provider":provider,"model":"other"});
        implement["fallbacks"] = json!([]);
        ok(case.send(implement));
        let calls = case.calls();
        assert_eq!(calls[2].session_id, None, "{provider}");
        assert!(calls[2].prompt.contains(case.win["text"].as_str().unwrap()));
        assert_eq!(calls[2].cwd, calls[1].cwd);
    }
}

#[test]
fn hands_off_the_selected_plan_when_the_planner_returned_no_native_session() {
    let case = setup("no-session", 2, false);
    let workflow = ok(case.send(case.implement.clone()))["workflow"].clone();
    let calls = case.calls();
    assert_eq!(calls[2].session_id, None);
    assert!(calls[2].prompt.contains(case.win["text"].as_str().unwrap()));
    let checkpoint = workflow["checkpoint"].as_str().unwrap();
    assert!(checkpoint.contains("Fresh handoff"), "{checkpoint}");
    assert!(
        checkpoint.contains("6 cached input tokens reported"),
        "{checkpoint}"
    );
}

#[test]
fn skips_an_exhausted_or_unverifiable_fallback_and_uses_the_next_authorized_route() {
    for mode in ["unavailable", "date-only-reset"] {
        let case = setup(mode, 2, false);
        let mut implement = case.implement.clone();
        implement["fallbacks"]
            .as_array_mut()
            .unwrap()
            .push(json!({"provider":"codex"}));
        let workflow = ok(case.send(implement))["workflow"].clone();
        let providers: Vec<_> = case.calls().iter().map(|c| c.provider).collect();
        use ProviderId::*;
        assert_eq!(providers, [Codex, Claude, Claude, Codex], "{mode}");
        assert_eq!(workflow["phase"], "implemented");
    }
}

#[test]
fn allows_synthesis_without_using_an_unrelated_planners_native_session() {
    let case = setup("success", 2, false);
    let synthesized = ok(case.send(json!({"type":"workflows.synthesize",
        "taskId":case.implement["taskId"],"judge":{"provider":"claude"}})));
    assert_eq!(
        synthesized["workflow"]["plans"].as_array().unwrap().len(),
        3
    );
    let judge = &case.calls()[2];
    assert!(judge.prompt.contains("Proposal 1") && judge.prompt.contains("Proposal 2"));
    assert_eq!(judge.session_id, None);
}

#[test]
fn hands_off_only_an_explicit_quota_failure_to_a_live_preauthorized_target_with_a_checkpoint() {
    let case = setup("quota", 2, false);
    let result = ok(case.send(case.implement.clone()));
    assert_eq!(result["workflow"]["phase"], "implemented");
    let calls = case.calls();
    assert_eq!(calls.len(), 4);
    let fallback = &calls[3];
    assert_eq!(fallback.provider, ProviderId::Antigravity);
    assert_eq!(fallback.model.as_deref(), Some("other"));
    assert_eq!(fallback.permission, Permission::Auto);
    assert_eq!(fallback.session_id, None);
    assert!(fallback.prompt.contains(case.win["text"].as_str().unwrap()));
    assert!(fallback.prompt.contains("Remaining: tests"));
    let checkpoint = result["workflow"]["checkpoint"].as_str().unwrap();
    assert!(checkpoint.contains("quota exhausted"), "{checkpoint}");
}

#[test]
fn pauses_without_dispatching_fallback_work() {
    for mode in ["failure", "uncertain", "cancelled", "stale"] {
        let mut case = setup(mode, 2, false);
        let workflow = ok(case.send(case.implement.clone()))["workflow"].clone();
        assert_eq!(workflow["phase"], "paused", "{mode}");
        case.restart();
        assert_eq!(case.calls().len(), 3, "{mode}");
    }
}

#[test]
fn retains_the_winning_isolated_worktree_and_session_when_planners_run_concurrently() {
    let case = setup("success", 3, true);
    let calls = case.calls();
    assert_ne!(calls[0].cwd, calls[1].cwd);
    let claude = calls
        .iter()
        .find(|c| c.provider == ProviderId::Claude)
        .unwrap()
        .clone();
    let result = ok(case.send(case.implement.clone()));
    assert_eq!(result["task"]["id"], case.win["taskId"]);
    assert_eq!(result["task"]["worktreePath"], claude.cwd.as_str());
    let implementer = &case.calls()[2];
    assert_eq!(implementer.cwd, claude.cwd);
    assert!(implementer.session_id.is_some());
}

#[test]
fn never_authorizes_a_fallback_after_the_workflow_is_stopped() {
    let case = setup("quota", 2, false);
    // Cancelled before the first route: nothing runs and the receipt stays unused, so the same
    // request may run later. (TS threw here; Rust returns the unchanged comparison.)
    let cancelled = flag();
    cancelled.store(true, Ordering::Release);
    let untouched = ok(send_as(
        &case.c,
        "approve",
        case.implement.clone(),
        &cancelled,
    ));
    assert_eq!(untouched["workflow"]["phase"], "compare");
    assert_eq!(case.calls().len(), 2);
    // Stopped as the quota-exhausted turn finishes: the fallback must not be authorized.
    case.stop_on_finish.store(false, Ordering::Release);
    ok(send_as(
        &case.c,
        "approve",
        case.implement.clone(),
        &case.stop_on_finish,
    ));
    assert_eq!(case.calls().len(), 3);
}

#[test]
fn refuses_a_second_implementation_racing_for_another_planner() {
    let case = setup("success", 2, false);
    let view = ok(case.send(json!({"type":"tasks.get","taskId":case.implement["taskId"]})));
    let mut other = case.implement.clone();
    other["planTurnId"] = view["workflow"]["plans"][0]["turnId"].clone();
    let results = thread::scope(|s| {
        let a = s.spawn(|| case.send(case.implement.clone()));
        let b = s.spawn(|| case.send(other));
        [a.join().unwrap(), b.join().unwrap()]
    });
    assert_eq!(
        results.iter().filter(|r| r["ok"] == true).count(),
        1,
        "{results:?}"
    );
    assert_eq!(case.calls().len(), 3);
}

#[test]
fn requires_a_fresh_manual_choice_at_tier_four_and_refuses_stale_plans() {
    let case = setup("success", 4, false);
    assert_eq!(code(&case.send(case.implement.clone())), "MANUAL_ONLY");
    ok(case.send(start(
        case.win["taskId"].as_str().unwrap(),
        "codex",
        "new request",
    )));
    let mut manual = case.implement.clone();
    manual["fallbacks"] = json!([]);
    assert_eq!(code(&case.send(manual)), "STALE_SOURCE_TURN");
    assert_eq!(case.calls().len(), 3);
}

#[test]
fn archiving_a_thread_removes_its_clean_worktree_and_refuses_a_dirty_one() {
    let case = setup("plan", 2, true);
    // The visible thread, plus a hidden planner thread with its own worktree.
    let id = case.implement["taskId"].clone();
    let worktree = |task: &Value| {
        let status = json!({"type":"tasks.worktree.status","taskId":task});
        let found = ok(case.send(status))["worktree"].clone();
        Path::new(found["worktreePath"].as_str().unwrap()).to_owned()
    };
    assert_ne!(id, case.win["taskId"]);
    let (path, sibling) = (worktree(&id), worktree(&case.win["taskId"]));
    let archive = json!({"type":"tasks.archive","taskId":id,"archived":true});

    let (planner, _) = case
        .c
        .task_project(case.win["taskId"].as_str().unwrap())
        .unwrap();
    let record = crate::sandbox::record_path(case.home.path(), &planner);
    std::fs::create_dir_all(record.parent().unwrap()).unwrap();
    std::fs::write(&record, "{}").unwrap();
    let busy = serde_json::to_string(&case.send(archive.clone())).unwrap();
    assert!(busy.contains("SANDBOX_ACTIVE"), "{busy}");
    assert!(path.exists() && sibling.exists());
    std::fs::remove_file(record).unwrap();

    std::fs::write(path.join("dirty.txt"), "x").unwrap();
    let refused = serde_json::to_string(&case.send(archive.clone())).unwrap();
    assert!(refused.contains("WORKTREE_DIRTY"), "{refused}");
    assert!(path.exists() && sibling.exists());

    std::fs::remove_file(path.join("dirty.txt")).unwrap();
    let archived = ok(case.send(archive));
    assert!(archived["task"]["archivedAt"].is_string(), "{archived}");
    assert!(archived["task"]["worktreePath"].is_null(), "{archived}");
    assert!(!path.exists() && !sibling.exists());
}

#[test]
fn a_planner_that_returns_nothing_is_failed_with_the_reason() {
    for (asks, ends, reason) in [
        (false, "completed", "The provider returned no reply."),
        (false, "failed", "The provider returned no reply."),
        (true, "completed", "Declined: dir"),
        (true, "failed", "Declined: dir"),
    ] {
        let api = Arc::new(Fixture {
            asks: asks
                .then(|| crate::providers::ApprovalRequest {
                    kind: CommanderApprovalKind::Command,
                    target: "dir".into(),
                    reason: None,
                    outside_sandbox: false,
                })
                .into_iter()
                .collect(),
            ..Fixture::with(move |c, _, _| {
                finished(
                    c,
                    json!({"outcome":ends,"exitCode":0,"evidence":"provider_result"}),
                )
            })
        });
        let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
        let c = open(home.path(), &api);
        let (project, _) = project_task(&c, root.path());
        let plan = ok(send(
            &c,
            json!({"type":"workflows.plan","projectId":project,"title":"Fix","kind":"bug","tier":1,
                "objective":"Fix","pstack":false,"useWorktrees":false,"planners":[{"provider":"antigravity"}]}),
        ))["workflow"]["plans"][0]
            .clone();
        assert_eq!(plan["outcome"], "failed", "{plan}");
        assert_eq!(plan["reason"], reason, "{plan}");
    }
}

#[test]
fn invalid_sandbox_never_falls_back_to_host() {
    let case = setup("success", 3, true);
    let (planner, _) = case
        .c
        .task_project(case.win["taskId"].as_str().unwrap())
        .unwrap();
    let record = crate::sandbox::record_path(case.home.path(), &planner);
    std::fs::create_dir_all(record.parent().unwrap()).unwrap();
    std::fs::write(record, "{}").unwrap();
    let before = case.calls().len();
    let result = serde_json::to_string(&case.send(case.implement.clone())).unwrap();
    assert!(result.contains("SANDBOX_UNAVAILABLE"), "{result}");
    assert_eq!(case.calls().len(), before);
}

#[test]
fn stores_clean_user_messages_across_workflow_phases_while_dispatching_full_instructions() {
    let case = setup("quota", 2, false);
    // setup() ran workflows.plan without displayPrompt (CLI caller): user message uses objective.
    let plan_task = case.win["taskId"].as_str().unwrap();
    let user_messages = |task: &str| -> Vec<Value> {
        ok(case.send(json!({"type":"history.get","taskId":task})))["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "user")
            .cloned()
            .collect()
    };
    let initial = user_messages(plan_task);
    assert_eq!(initial[0]["content"], "Track changes");
    assert!(initial[0].get("issue").is_none());

    // Implement (resume) + fallback (handoff) + verify.
    let implemented = ok(case.send(case.implement.clone()));
    assert_eq!(implemented["workflow"]["phase"], "implemented");
    ok(case.send(json!({
        "type": "workflows.verify",
        "taskId": plan_task,
        "verifier": {"provider": "codex"}
    })));
    let after = user_messages(plan_task);
    assert_eq!(after[0]["content"], "Track changes");
    assert_eq!(after[1]["content"], "Implement the approved plan.");
    assert_eq!(after[2]["content"], "Continue the approved implementation.");
    assert_eq!(after[3]["content"], "Verify the implementation against the plan.");

    let calls = case.calls();
    assert!(calls[0].prompt.contains("Read-only planning."));
    assert!(calls[2].prompt.contains("Implement the approved multiphase plan"));
    assert!(calls[3].prompt.contains("Continue the approved implementation after a quota stop"));
    assert!(calls[4].prompt.contains("Review the selected implementation independently"));

    // Linked workflow with explicit empty displayPrompt + synthesis.
    ok(case.send(json!({"type":"projects.update","projectId":case.project,"githubRepo":"example/desktop"})));
    let mut linked = case.start.clone();
    linked["title"] = json!("Export CSV bug");
    linked["objective"] = json!("Export CSV bug\n\nFull issue body");
    linked["displayPrompt"] = json!("");
    linked["githubIssue"] = json!({"repo":"example/desktop","number":42});
    let planned = ok(case.send(linked));
    let linked_task = planned["task"]["id"].as_str().unwrap();
    let linked_msgs = user_messages(linked_task);
    assert_eq!(linked_msgs[0]["content"], "");
    assert_eq!(
        linked_msgs[0]["issue"],
        json!({"repo":"example/desktop","number":42,"title":"Export CSV bug"})
    );

    let synth = ok(case.send(json!({
        "type": "workflows.synthesize",
        "taskId": linked_task,
        "judge": {"provider": "claude"}
    })));
    let synth_task = synth["workflow"]["plans"][2]["taskId"].as_str().unwrap();
    let synth_msgs = user_messages(synth_task);
    assert_eq!(synth_msgs[0]["content"], "Synthesize a recommendation from the plans.");
    assert!(synth_msgs[0].get("issue").is_none());
    let all_calls = case.calls();
    assert!(all_calls.last().unwrap().prompt.contains("Synthesize a single recommendation"));
}
