//! Permission requests at the provider boundary: who may answer, and what survives Stop,
//! a second client, shutdown, and a crash.
use super::*;
use crate::providers::ApprovalRequest;
use CommanderApprovalKind as Kind;

fn ask(kind: Kind, target: &str) -> ApprovalRequest {
    ApprovalRequest {
        kind,
        target: target.into(),
        reason: None,
        outside_sandbox: false,
    }
}
fn command(target: &str) -> ApprovalRequest {
    ask(Kind::Command, target)
}
/// A provider that asks for `asks` on every turn, then ends normally with `text`.
fn asking(asks: Vec<ApprovalRequest>, text: &'static str) -> Arc<Fixture> {
    Arc::new(Fixture {
        asks,
        ..Fixture::with(move |c, _, e| {
            if !text.is_empty() {
                emit(e, json!({"type":"text_delta","text":text})).unwrap();
            }
            emit(e, json!({"type":"result","status":"success"})).unwrap();
            completed(c)
        })
    })
}
fn writable(c: &Commander, task: &str) {
    ok(send(
        c,
        json!({"type":"tasks.update","taskId":task,"permissionProfile":"workspace-write"}),
    ));
}
fn list(c: &Commander, task: Option<&str>) -> Vec<Value> {
    let mut command = json!({"type":"approvals.list"});
    if let Some(task) = task {
        command["taskId"] = json!(task)
    }
    ok(send(c, command))["approvals"]
        .as_array()
        .unwrap()
        .clone()
}
fn answer(c: &Commander, approval: &Value, answer: &str) -> Value {
    send(
        c,
        json!({"type":"approvals.answer","approvalId":approval["id"],"answer":answer}),
    )
}
fn pending(c: &Commander) -> Value {
    wait_for(|| !list(c, None).is_empty());
    list(c, None).remove(0)
}
fn decided(c: &Commander, task: &str) -> Vec<(String, String)> {
    list(c, Some(task))
        .iter()
        .map(|a| {
            (
                a["state"].as_str().unwrap().into(),
                a["decidedBy"].as_str().unwrap_or("").into(),
            )
        })
        .collect()
}
fn pair(state: &str, by: &str) -> (String, String) {
    (state.into(), by.into())
}

#[test]
fn two_clients_answering_at_once_get_one_decision() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![command("npm test")], "Done");
    let seen = Arc::default();
    let desktop = open_with(home.path(), &api, Arc::new(NativeContext), recorder(&seen));
    let cli = open(home.path(), &api);
    let (_, task) = project_task(&desktop, root.path());
    writable(&desktop, &task);
    thread::scope(|s| {
        let turn = s.spawn(|| send_as(&desktop, "turn", start(&task, "codex", "Fix"), &flag()));
        let approval = pending(&cli);
        assert_eq!(
            (&approval["target"], &approval["taskId"]),
            (&json!("npm test"), &json!(task))
        );
        let gate = std::sync::Barrier::new(2);
        let race = |c: &Commander, choice: &str| {
            gate.wait();
            answer(c, &approval, choice)
        };
        let (allow, decline) = thread::scope(|s| {
            let allow = s.spawn(|| race(&desktop, "allow-once"));
            let decline = s.spawn(|| race(&cli, "decline"));
            (allow.join().unwrap(), decline.join().unwrap())
        });
        assert_ne!(allow["ok"], decline["ok"], "{allow} {decline}");
        let allowed = allow["ok"] == true;
        let loser = if allowed { &decline } else { &allow };
        assert_eq!(code(loser), "APPROVAL_CLOSED");
        ok(turn.join().unwrap());
        assert_eq!(api.answers(), [Some(allowed)]);
        let state = if allowed { "allowed" } else { "declined" };
        assert_eq!(decided(&cli, &task), [pair(state, "user")]);
        // The turn's own client learns the answer, whichever client gave it.
        let states: Vec<_> = seen
            .lock()
            .unwrap()
            .iter()
            .filter(|e: &&Value| e["type"] == "turn.approval" && e["requestId"] == "turn")
            .map(|e| e["approval"]["state"].clone())
            .collect();
        assert_eq!(states, ["pending", state]);
    });
}

#[test]
fn an_answer_retry_returns_the_saved_decision() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![command("npm test")], "Done");
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    writable(&c, &task);
    thread::scope(|s| {
        let turn = s.spawn(|| send(&c, start(&task, "claude", "Fix")));
        let approval = pending(&c);
        let command =
            json!({"type":"approvals.answer","approvalId":approval["id"],"answer":"allow-once"});
        for _ in 0..2 {
            let saved = ok(send_as(&c, "same", command.clone(), &flag()));
            assert_eq!(saved["approval"]["state"], "allowed");
        }
        ok(turn.join().unwrap());
    });
}

#[test]
fn stop_while_waiting_declines_the_request_and_ends_the_turn() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![command("npm test")], "");
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    writable(&c, &task);
    thread::scope(|s| {
        let turn = s.spawn(|| send(&c, start(&task, "codex", "Fix")));
        let approval = pending(&c);
        let stop = json!({"type":"turns.stop","turnId":approval["turnId"]});
        assert_eq!(ok(send(&c, stop))["stopRequested"], true);
        assert_eq!(
            code(&answer(&c, &approval, "allow-once")),
            "APPROVAL_CLOSED"
        );
        let turn = ok(turn.join().unwrap())["turn"].clone();
        assert_eq!(turn["outcome"], "cancelled");
        // The request proves delivery, so the thread can go on without a reconciliation.
        assert_eq!(turn["deliveryState"], "delivered");
    });
    assert_eq!(decided(&c, &task), [pair("declined", "stop")]);
    assert!(api.answers().is_empty());
}

#[test]
fn a_request_saved_after_stop_is_already_declined() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    // Too long to review, so it is declined at once and the next request follows immediately.
    let api = asking(vec![command(&"x".repeat(40_000)), command("two")], "");
    let c = open_with(home.path(), &api, Arc::new(NativeContext), |c, e| {
        if e["type"] == "turn.approval" && e["approval"]["decidedBy"] == "commander" {
            ok(send(c, json!({"type":"turns.stop","turnId":e["turnId"]})));
        }
    });
    let (_, task) = project_task(&c, root.path());
    writable(&c, &task);
    let value = ok(send(&c, start(&task, "codex", "Fix")));
    assert_eq!(value["turn"]["outcome"], "cancelled");
    assert_eq!(
        decided(&c, &task),
        [pair("declined", "commander"), pair("declined", "stop")]
    );
}

#[test]
fn closing_commander_expires_a_waiting_request_and_needs_recovery() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![command("npm test")], "");
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    writable(&c, &task);
    thread::scope(|s| {
        let turn = s.spawn(|| send(&c, start(&task, "codex", "Fix")));
        pending(&c);
        c.close_approvals();
        assert_eq!(ok(turn.join().unwrap())["turn"]["outcome"], "uncertain");
    });
    assert_eq!(decided(&c, &task), [pair("expired", "commander")]);
    assert_eq!(
        code(&send(&c, start(&task, "codex", "Again"))),
        "RECONCILIATION_REQUIRED"
    );
}

#[test]
fn a_crash_while_waiting_expires_the_request_and_never_approves_or_resends_it() {
    let (home, root, crashed) = (tempdir().unwrap(), tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![command("npm test")], "");
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    writable(&c, &task);
    let approval = thread::scope(|s| {
        let turn = s.spawn(|| send(&c, start(&task, "codex", "Fix")));
        let approval = pending(&c);
        crash_image(home.path(), crashed.path());
        ok(answer(&c, &approval, "decline"));
        ok(turn.join().unwrap());
        approval
    });
    let replay = asking(vec![], "");
    // The owner dies while this client is open, so only the answer itself can notice.
    set_owner(crashed.path(), 1);
    let c = open(crashed.path(), &replay);
    assert_eq!(decided(&c, &task), [pair("pending", "")]);
    set_owner(crashed.path(), dead_pid());
    assert_eq!(
        code(&answer(&c, &approval, "allow-once")),
        "APPROVAL_CLOSED"
    );
    assert_eq!(decided(&c, &task), [pair("expired", "commander")]);
    assert_eq!(turns(&c, &task)[0]["outcome"], "uncertain");
    assert!(kinds(&c, &task).contains(&"turn.recovered".into()));
    assert!(replay.calls().is_empty());
    assert_eq!(
        code(&send(&c, start(&task, "codex", "Again"))),
        "RECONCILIATION_REQUIRED"
    );
}

#[test]
fn a_read_only_task_cannot_be_talked_into_writing() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(
        vec![
            command("npm test"),
            ask(Kind::FileChange, "src/main.rs"),
            ask(Kind::Other, "Extra permissions {}"),
        ],
        "",
    );
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    let value = ok(send(&c, start(&task, "codex", "Fix")));
    // Nothing changed and nothing was said, so the turn did not complete.
    assert_eq!(value["turn"]["outcome"], "failed");
    assert_eq!(api.answers(), [Some(false); 3]);
    assert_eq!(decided(&c, &task), vec![pair("declined", "read-only"); 3]);
    for approval in list(&c, Some(&task)) {
        assert_eq!(
            code(&answer(&c, &approval, "allow-once")),
            "APPROVAL_CLOSED"
        );
    }
}

#[test]
fn hidden_panel_seats_never_ask() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![ask(Kind::FileRead, "/etc/hosts")], "Reply");
    let c = open(home.path(), &api);
    let (project, _) = project_task(&c, root.path());
    let seat = ok(send(
        &c,
        json!({"type":"tasks.create","projectId":project,"title":"Seat","kind":"seat"}),
    ))["task"]["id"]
        .clone();
    let seat = seat.as_str().unwrap();
    ok(send(&c, start(seat, "claude", "Review")));
    assert_eq!(decided(&c, seat), [pair("declined", "commander")]);
}

#[test]
fn a_thread_rule_matches_only_the_same_provider_kind_and_exact_target() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = asking(vec![command("npm test")], "Done");
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    let (_, other) = project_task(&c, root.path());
    writable(&c, &task);
    writable(&c, &other);
    let run = |c: &Commander, task: &str, provider: &str, choice: Option<&str>| {
        thread::scope(|s| {
            let turn = s.spawn(|| send(c, start(task, provider, "Fix")));
            if let Some(choice) = choice {
                ok(answer(c, &pending(c), choice));
            }
            ok(turn.join().unwrap());
        })
    };
    run(&c, &task, "codex", Some("allow-thread"));
    run(&c, &task, "codex", None);
    assert_eq!(
        decided(&c, &task),
        [pair("allowed", "user"), pair("allowed", "thread-rule")]
    );
    run(&c, &task, "claude", Some("decline"));
    run(&c, &other, "codex", Some("decline"));
    drop(c);
    for near in [
        command("npm test "),
        command("npm test && git push"),
        ask(Kind::FileChange, "npm test"),
        ApprovalRequest {
            outside_sandbox: true,
            ..command("npm test")
        },
    ] {
        let c = open(home.path(), &asking(vec![near], "Done"));
        run(&c, &task, "codex", Some("decline"));
    }
    // A rule given inside a sandbox does not reach the host.
    sql(home.path())
        .execute("UPDATE turns SET metadata_json=json_set(metadata_json,'$.sandboxId','vm') WHERE id IN (SELECT turn_id FROM approvals WHERE answer='allow-thread')", [])
        .unwrap();
    let c = open(home.path(), &api);
    run(&c, &task, "codex", Some("decline"));
}

#[test]
fn a_target_with_a_credential_is_stored_redacted_and_cannot_become_a_rule() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let secret = format!("ghp_{}", "A".repeat(36));
    let api = asking(
        vec![command(&format!(
            "curl -H 'Authorization: Bearer {secret}' x"
        ))],
        "Done",
    );
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    writable(&c, &task);
    thread::scope(|s| {
        let turn = s.spawn(|| send(&c, start(&task, "codex", "Fix")));
        let approval = pending(&c);
        assert_eq!(approval["canAllowThread"], false);
        assert_eq!(
            code(&answer(&c, &approval, "allow-thread")),
            "THREAD_RULE_UNAVAILABLE"
        );
        ok(answer(&c, &approval, "allow-once"));
        ok(turn.join().unwrap());
    });
    assert!(!json!(list(&c, Some(&task))).to_string().contains(&secret));
    assert!(!json!(stored_events(&c, &task))
        .to_string()
        .contains(&secret));
}

#[test]
fn only_reads_that_resolve_inside_a_skill_folder_skip_the_question() {
    let home = tempdir().unwrap();
    let skills = home.path().join(".claude/skills/demo");
    fs::create_dir_all(&skills).unwrap();
    fs::write(skills.join("SKILL.md"), "").unwrap();
    fs::write(home.path().join("private.txt"), "").unwrap();
    fs::create_dir_all(home.path().join(".claude/skills-private")).unwrap();
    fs::write(home.path().join(".claude/skills-private/x"), "").unwrap();
    let inside = |target: &str| {
        super::super::approvals::in_skill_folder(
            home.path(),
            "/",
            home.path().join(target).to_str().unwrap(),
        )
    };
    assert!(inside(".claude/skills/demo/SKILL.md"));
    assert!(!inside(".claude/skills/demo/../../../private.txt"));
    assert!(!inside(".claude/skills-private/x"));
    assert!(!inside(".claude/skills/demo/missing.md"));
}

#[test]
fn a_refused_turn_completes_only_when_it_replied_or_changed_something() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    type Tools = &'static [(&'static str, &'static str)];
    let cases: [(&str, Tools, &str); 6] = [
        ("", &[], "failed"),
        ("", &[("file", "completed")], "completed"),
        ("", &[("file", "failed")], "failed"),
        ("", &[("search", "completed")], "failed"),
        // The first command may have written files, so nothing proves the turn did nothing.
        (
            "",
            &[("command", "completed"), ("command", "failed")],
            "completed",
        ),
        ("I could not run it.", &[], "completed"),
    ];
    for (text, tools, expected) in cases {
        let api = Arc::new(Fixture {
            asks: vec![command("npm test")],
            ..Fixture::with(move |c, _, e| {
                for (kind, state) in tools {
                    emit(e, json!({"type":"tool","kind":kind,"state":state})).unwrap();
                }
                emit(e, json!({"type":"text_delta","text":text})).unwrap();
                emit(e, json!({"type":"result","status":"success"})).unwrap();
                completed(c)
            })
        });
        let c = open(home.path(), &api);
        let (_, task) = project_task(&c, root.path());
        writable(&c, &task);
        thread::scope(|s| {
            let turn = s.spawn(|| send(&c, start(&task, "antigravity", "Fix")));
            ok(answer(&c, &pending(&c), "decline"));
            let turn = ok(turn.join().unwrap());
            assert_eq!(turn["turn"]["outcome"], expected, "{text:?} {tools:?}");
        });
    }
}

#[test]
fn only_the_pstack_settings_file_itself_is_matched() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    std::fs::create_dir(home.path().join(".agents")).unwrap();
    for file in ["pstack-models.md", "other.md"] {
        std::fs::write(home.path().join(".agents").join(file), "").unwrap();
    }
    let may = |file: &str| {
        let target = home.path().join(".agents").join(file);
        crate::dispatcher::approvals::is_pstack_settings(
            home.path(),
            &root.path().to_string_lossy(),
            &target.to_string_lossy(),
        )
    };
    assert!(may("pstack-models.md"));
    assert!(!may("other.md"));
    assert!(!may("pstack-models.md/../other.md"));
}

#[test]
fn hidden_turns_read_the_project_without_asking_and_nothing_outside_it() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let outside = tempdir().unwrap();
    std::fs::write(root.path().join("add.js"), "").unwrap();
    std::fs::write(outside.path().join("secret"), "").unwrap();
    let secret = outside.path().join("secret").to_string_lossy().into_owned();
    let api = asking(
        vec![
            ask(Kind::FileRead, "add.js"),
            ask(Kind::FileRead, &secret),
            ask(Kind::FileChange, "add.js"),
        ],
        "Plan",
    );
    let c = open(home.path(), &api);
    let (project, _) = project_task(&c, root.path());
    let seat = ok(send(
        &c,
        json!({"type":"tasks.create","projectId":project,"title":"Seat","kind":"seat"}),
    ))["task"]["id"]
        .clone();
    let seat = seat.as_str().unwrap();
    ok(send(&c, start(seat, "antigravity", "Plan")));
    assert_eq!(api.answers(), [Some(true), Some(false), Some(false)]);
    assert_eq!(list(&c, Some(seat)).len(), 2);
}
