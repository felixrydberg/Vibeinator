use super::*;
use CommanderHandoffStatus::{InsufficientBudget, Ready};

fn fixture() -> (tempfile::TempDir, Connection) {
    let temp = tempfile::tempdir().unwrap();
    let db = crate::storage::open_store_at(&temp.path().join("commander.sqlite")).unwrap();
    db.execute_batch(
        "INSERT INTO projects(id,root_path,name,objective,created_at,updated_at)
       VALUES ('p','.', 'project','Build the app','now','now');
       INSERT INTO tasks(id,project_id,title,objective,status,created_at,updated_at)
       VALUES ('t','p','task','Task objective','open','now','now'),
              ('other','p','other','Other work','open','now','now');",
    )
    .unwrap();
    (temp, db)
}
fn add_message(db: &Connection, ordinal: u64, text: &str) {
    db.execute(
        "INSERT INTO messages(id,task_id,ordinal,role,content,created_at)
        VALUES (?,'t',?,'user',?,'now')",
        params![format!("m{ordinal}"), ordinal, text],
    )
    .unwrap();
}
fn request() -> HandoffInput {
    HandoffInput {
        request_id: "request".into(),
        task_id: "t".into(),
        current_request: "Keep this exact\n\"request\".".into(),
        ..Default::default()
    }
}

#[test]
fn separates_project_and_task_sources_and_preserves_imported_facts() {
    let (_temp, db) = fixture();
    db.execute_batch(
        "INSERT INTO summaries(id,scope_kind,scope_id,epoch,revision,content,created_at)
        VALUES('legacy','task','t',1,1,'Retain imported fact','then');
        INSERT INTO summary_heads VALUES('task','t','legacy');
        INSERT INTO events(project_id,sequence,kind,payload_json,created_at) VALUES
        ('p',1,'project.decision','{\"decision\":\"Keep SQLite\",\"id\":\"internal\"}','now');",
    )
    .unwrap();
    let secret = format!("ghp_{}", "A".repeat(32));
    add_message(&db, 1, &format!("Task request {secret}"));
    let project = refresh_summary(&db, CommanderSummaryScope::project("p"))
        .unwrap()
        .content
        .unwrap();
    assert!(project.contains("Keep SQLite"));
    assert!(!project.contains("Task request") && !project.contains("internal"));
    let task = refresh_summary(&db, CommanderSummaryScope::task("t")).unwrap();
    let repeated = refresh_summary(&db, CommanderSummaryScope::task("t")).unwrap();
    assert_eq!(task, repeated);
    assert_eq!(task.revision, Some(2));
    let text = task.content.unwrap();
    assert!(text.contains("Task request [redacted]") && !text.contains(&secret));
    assert_eq!(text.matches("Retain imported fact").count(), 1);
}

#[test]
fn handoff_preserves_request_and_idempotency_but_rejects_reuse() {
    let (_temp, db) = fixture();
    add_message(&db, 1, "Quoted old request");
    let handoff = prepare_handoff(&db, request()).unwrap();
    assert_eq!(handoff.status, Ready);
    assert_eq!(handoff.packet["latestRequest"], request().current_request);
    assert_eq!(
        handoff.packet["history"]["messages"][0]["content"],
        "Quoted old request"
    );
    assert_eq!(prepare_handoff(&db, request()).unwrap(), handoff);
    let mut changed = request();
    changed.current_request = "different".into();
    assert_eq!(
        prepare_handoff(&db, changed).unwrap_err(),
        "IDEMPOTENCY_CONFLICT"
    );
    db.execute("UPDATE handoffs SET packet_json='{}'", [])
        .unwrap();
    assert!(prepare_handoff(&db, request())
        .unwrap_err()
        .contains("integrity"));
}

#[test]
fn unicode_packet_budget_never_shortens_user_input() {
    let (_temp, db) = fixture();
    let mut i = request();
    i.max_chars = Some(1);
    let handoff = prepare_handoff(&db, i.clone()).unwrap();
    assert_eq!(handoff.status, InsufficientBudget);
    assert_eq!(handoff.dispatch_text, Some(None));
    assert_eq!(
        db.query_row("SELECT count(*) FROM handoffs", [], |r| r
            .get::<_, usize>(0))
            .unwrap(),
        0
    );
    for n in 1..=14 {
        add_message(&db, n, "older context")
    }
    add_message(&db, 15, &"🧠".repeat(50000));
    i.max_chars = Some(2500);
    let handoff = prepare_handoff(&db, i).unwrap();
    assert!(len(&handoff.dispatch_text.unwrap().unwrap()) <= 2500);
    assert_eq!(handoff.packet["latestRequest"], request().current_request);
    assert!(
        handoff.packet["omissions"]["historyMessages"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert!(handoff.packet["history"]["messages"][0]["content"]
        .as_str()
        .unwrap()
        .ends_with("[truncated]"));
}

#[test]
fn failed_refresh_prioritizes_unsummarized_messages() {
    let (_temp, db) = fixture();
    add_message(&db, 1, "old");
    let old = refresh_summary(&db, CommanderSummaryScope::task("t")).unwrap();
    add_message(&db, 2, "fresh evidence");
    db.execute(
        "UPDATE tasks SET objective=? WHERE id='t'",
        ["very long objective ".repeat(600)],
    )
    .unwrap();
    db.execute_batch("DROP TABLE events").unwrap();
    let mut i = request();
    i.current_request = "keep ".repeat(4500);
    let h = prepare_handoff(&db, i).unwrap();
    assert_eq!(h.status, Ready);
    assert!(len(&h.dispatch_text.unwrap().unwrap()) <= 32000);
    assert_eq!(h.packet["summaryRefresh"]["task"], "failed");
    assert_eq!(h.packet["summaryRevisions"]["task"], old.revision.unwrap());
    assert_eq!(h.packet["sourceWatermarks"]["taskMessageOrdinal"], 2);
    assert!(h.packet["history"]["marker"]
        .as_str()
        .unwrap()
        .contains("UNSUMMARIZED"));
    assert_eq!(
        h.packet["history"]["messages"][0]["content"],
        "fresh evidence"
    );
}

#[test]
fn recall_fts_respects_scope() {
    let (_temp, db) = fixture();
    add_message(&db, 1, "audit entry");
    add_message(&db, 2, "other topic");
    db.execute_batch(
        "INSERT INTO messages(id,task_id,ordinal,role,content,created_at)
        VALUES('other-msg','other',1,'assistant','audit trail','now')",
    )
    .unwrap();
    for (id, scope, count) in [
        ("t", CommanderRecallScope::Task, 1),
        ("p", CommanderRecallScope::Project, 2),
    ] {
        let r = prepare_recall(
            &db,
            RecallInput {
                task_id: "t".into(),
                request_id: id.into(),
                scope: Some(scope),
                query: Some("audit".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(r.packet["excerpts"].as_array().unwrap().len(), count);
    }
}
