//! Dispatcher regression tests ported from the retired TypeScript suites
//! (apps/commander/src/lifecycle.test.ts and dispatcher.test.ts). Providers are in-process
//! fixtures behind `ProviderApi`; every home and project root is a fresh temporary directory.
use super::*;
use crate::providers::{ApprovalRequest, Approvals};
use std::{
    fs,
    sync::Weak,
    thread,
    time::{Duration, Instant},
};
use tempfile::tempdir;

mod approvals;
mod workflows;

type Emit<'a> = dyn FnMut(ProviderEvent) -> std::result::Result<(), String> + 'a;
type Run = dyn Fn(&Call, &AtomicBool, &mut Emit<'_>) -> ProviderRunResult + Send + Sync;
type Reply = Box<dyn Fn(ProviderId) -> Value + Send + Sync>;

/// What a provider adapter was asked to do, as seen at the provider boundary.
#[derive(Clone, Debug)]
struct Call {
    n: usize,
    provider: ProviderId,
    model: Option<String>,
    session_id: Option<String>,
    permission: Permission,
    read_only: bool,
    cwd: String,
    prompt: String,
}

struct Fixture {
    calls: Mutex<Vec<Call>>,
    probed: Mutex<Vec<Option<String>>>,
    probe: Reply,
    usage: Reply,
    /// Permission requests made one at a time before `run`, and the decisions they got.
    asks: Vec<ApprovalRequest>,
    answers: Mutex<Vec<Option<bool>>>,
    run: Box<Run>,
}

fn probe(p: ProviderId) -> Value {
    json!({"provider":p,"installed":true,"authentication":"authenticated","models":["fixture-model"],
        "capabilities":{"start":true,"resume":true,"stop":true,"usage":true,"fullAccess":false},
        "pstack":{"installed":false,"path":null}})
}

impl Fixture {
    fn with(
        run: impl Fn(&Call, &AtomicBool, &mut Emit<'_>) -> ProviderRunResult + Send + Sync + 'static,
    ) -> Self {
        Self {
            calls: Mutex::default(),
            probed: Mutex::default(),
            probe: Box::new(probe),
            usage: Box::new(
                |p| json!({"provider":p,"supported":false,"observedAt":now(),"windows":[]}),
            ),
            asks: vec![],
            answers: Mutex::default(),
            run: Box::new(run),
        }
    }
    fn answers(&self) -> Vec<Option<bool>> {
        self.answers.lock().unwrap().clone()
    }
    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }
}

// Every method is overridden: the trait defaults would launch the installed provider CLIs.
impl ProviderApi for Fixture {
    fn probe_provider(&self, p: ProviderId, executable: Option<&str>) -> ProviderProbe {
        self.probed
            .lock()
            .unwrap()
            .push(executable.map(str::to_owned));
        serde_json::from_value((self.probe)(p)).unwrap()
    }
    fn get_provider_usage(&self, p: ProviderId, _: Option<&str>) -> ProviderUsage {
        serde_json::from_value((self.usage)(p)).unwrap()
    }
    fn run_provider(
        &self,
        input: RunProviderInput,
        cancel: &AtomicBool,
        emit: &mut Emit<'_>,
        approvals: &mut dyn Approvals,
    ) -> std::result::Result<ProviderRunResult, String> {
        let call = {
            let mut calls = self.calls.lock().unwrap();
            let call = Call {
                n: calls.len() + 1,
                provider: input.provider,
                model: input.model,
                session_id: input.session_id,
                permission: input.permission_profile,
                read_only: input.workflow_read_only,
                cwd: input.cwd,
                prompt: input.prompt,
            };
            calls.push(call.clone());
            call
        };
        for ask in &self.asks {
            let (id, mut decision) = approvals.request(ask.clone())?;
            let asked = Instant::now();
            while decision.is_none() {
                assert!(
                    asked.elapsed() < Duration::from_secs(20),
                    "no answer to permission request {id}: {ask:?}"
                );
                if cancel.load(Ordering::Acquire) {
                    return Ok(until_cancelled(&call, cancel));
                }
                thread::sleep(Duration::from_millis(5));
                decision = approvals.answer(&id)?;
            }
            self.answers.lock().unwrap().push(decision);
        }
        if !self.asks.is_empty() && cancel.load(Ordering::Acquire) {
            return Ok(until_cancelled(&call, cancel));
        }
        Ok((self.run)(&call, cancel, emit))
    }
}

fn fixture(
    run: impl Fn(&Call, &AtomicBool, &mut Emit<'_>) -> ProviderRunResult + Send + Sync + 'static,
) -> Arc<Fixture> {
    Arc::new(Fixture::with(run))
}
fn emit(e: &mut Emit<'_>, event: Value) -> std::result::Result<(), String> {
    e(serde_json::from_value(event).unwrap())
}
fn finished(call: &Call, mut result: Value) -> ProviderRunResult {
    result["provider"] = json!(call.provider);
    serde_json::from_value(result).unwrap()
}
fn completed(call: &Call) -> ProviderRunResult {
    finished(
        call,
        json!({"outcome":"completed","exitCode":0,"evidence":"provider_result"}),
    )
}
fn until_cancelled(call: &Call, cancel: &AtomicBool) -> ProviderRunResult {
    wait_for(|| cancel.load(Ordering::Acquire));
    finished(call, json!({"outcome":"cancelled","evidence":"signal"}))
}
fn wait_for(mut done: impl FnMut() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "timed out waiting for Commander state"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

/// Opens a Commander whose published events reach `hook` together with the Commander itself,
/// so a hook can read through the same public entry point a client would.
fn open_with(
    home: &Path,
    api: &Arc<Fixture>,
    context: Arc<dyn ContextApi>,
    hook: impl Fn(&Commander, &Value) + Send + Sync + 'static,
) -> Arc<Commander> {
    let api = api.clone();
    Arc::new_cyclic(|me: &Weak<Commander>| {
        let me = me.clone();
        let publish: Publisher = Arc::new(move |event| {
            if let Some(c) = me.upgrade() {
                hook(&c, &json!(event))
            }
        });
        open_with_apis(home, publish, api, context).unwrap()
    })
}
fn open(home: &Path, api: &Arc<Fixture>) -> Arc<Commander> {
    open_with(home, api, Arc::new(NativeContext), |_, _| {})
}
fn recorder(seen: &Arc<Mutex<Vec<Value>>>) -> impl Fn(&Commander, &Value) + Send + Sync {
    let seen = seen.clone();
    move |_, e| seen.lock().unwrap().push(e.clone())
}

fn flag() -> Arc<AtomicBool> {
    Arc::default()
}
fn send(c: &Commander, command: Value) -> Value {
    send_as(c, &id(), command, &flag())
}
fn send_as(c: &Commander, request: &str, command: Value, cancel: &Arc<AtomicBool>) -> Value {
    let parsed = parse_commander_command(command.clone())
        .unwrap_or_else(|e| panic!("{command}: {}", e.message));
    json!(c.dispatch(request.into(), parsed, cancel.clone()))
}
fn ok(result: Value) -> Value {
    assert_eq!(result["ok"], true, "{result}");
    result["value"].clone()
}
fn code(result: &Value) -> String {
    assert_eq!(result["ok"], false, "{result}");
    result["error"]["code"].as_str().unwrap().to_owned()
}
fn start(task: &str, provider: &str, prompt: &str) -> Value {
    json!({"type":"turns.start","taskId":task,"provider":provider,"prompt":prompt})
}
fn project_task(c: &Commander, root: &Path) -> (String, String) {
    let project = ok(send(
        c,
        json!({"type":"projects.create","rootPath":root,"name":"Lifecycle"}),
    ))["project"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let task = ok(send(
        c,
        json!({"type":"tasks.create","projectId":project,"title":"Lifecycle"}),
    ))["task"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    (project, task)
}
fn history(c: &Commander, task: &str) -> Vec<(String, String)> {
    let page = ok(send(c, json!({"type":"history.get","taskId":task})));
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| {
            (
                m["role"].as_str().unwrap().into(),
                m["content"].as_str().unwrap().into(),
            )
        })
        .collect()
}
fn stored_events(c: &Commander, task: &str) -> Vec<Value> {
    ok(send(c, json!({"type":"events.get","taskId":task})))["events"]
        .as_array()
        .unwrap()
        .clone()
}
fn kinds(c: &Commander, task: &str) -> Vec<String> {
    stored_events(c, task)
        .iter()
        .map(|e| e["kind"].as_str().unwrap().to_owned())
        .collect()
}
fn turns(c: &Commander, task: &str) -> Vec<Value> {
    ok(send(c, json!({"type":"tasks.get","taskId":task})))["turns"]
        .as_array()
        .unwrap()
        .clone()
}
/// A second connection, standing in for an operator or a fault outside Commander.
fn sql(home: &Path) -> Connection {
    let db = Connection::open(home.join("userdata/commander.sqlite")).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    db
}
fn count(db: &Connection, query: &str) -> u64 {
    db.query_row(query, [], |r| r.get(0)).unwrap()
}

/// The database as a crash would leave it, copied while the owner still runs.
fn crash_image(home: &Path, copy: &Path) {
    fs::create_dir_all(copy.join("userdata")).unwrap();
    let image = copy.join("userdata/commander.sqlite");
    sql(home)
        .execute("VACUUM INTO ?", [image.to_str().unwrap()])
        .unwrap();
}
fn set_owner(home: &Path, pid: u32) {
    let db = sql(home);
    let changed = db.execute("UPDATE owner_leases SET owner_pid=?", [pid]);
    assert_eq!(changed.unwrap(), 1);
    db.execute(
        "UPDATE projects SET owner_pid=? WHERE owner_pid IS NOT NULL",
        [pid],
    )
    .unwrap();
}
fn dead_pid() -> u32 {
    let mut exited = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--list")
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    exited.wait().unwrap();
    exited.id()
}

#[test]
fn unread_state_survives_restart_and_clears_when_read() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, _| completed(c));
    let unread = |c: &Commander, project: &str| {
        ok(send(
            c,
            json!({"type":"tasks.list","projectId":project,"unreadOnly":true}),
        ))["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let (project, task) = {
        let c = open(home.path(), &api);
        let (project, task) = project_task(&c, root.path());
        let before = ok(send(&c, json!({"type":"tasks.get","taskId":task})));
        assert_eq!(before["task"]["unread"], false);
        let marked = ok(send(
            &c,
            json!({"type":"tasks.update","taskId":task,"unread":true}),
        ));
        assert_eq!(marked["task"]["unread"], true);
        assert_eq!(marked["task"]["updatedAt"], before["task"]["updatedAt"]);
        assert_eq!(unread(&c, &project), std::slice::from_ref(&task));
        (project, task)
    };
    let c = open(home.path(), &api);
    let get = ok(send(&c, json!({"type":"tasks.get","taskId":task})));
    assert_eq!(get["task"]["unread"], true);
    ok(send(
        &c,
        json!({"type":"tasks.update","taskId":task,"unread":false}),
    ));
    assert!(unread(&c, &project).is_empty());
}

#[test]
fn subagents_stay_separate_from_parent_messages_and_other_tasks_after_restart() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        for agent in [
            json!({"id":"review","state":"started","name":"Reviewer"}),
            json!({"id":"review","state":"message","role":"user","text":"Check edits"}),
            json!({"id":"review","state":"message","role":"assistant","text":"Checked"}),
            json!({"id":"review","state":"completed"}),
            json!({"id":"other","state":"started"}),
        ] {
            emit(e, json!({"type":"subagent","agent":agent})).unwrap();
        }
        emit(e, json!({"type":"text_delta","text":"Parent reply"})).unwrap();
        emit(e, json!({"type":"result","status":"success"})).unwrap();
        completed(c)
    });
    let (task, other) = {
        let c = open(home.path(), &api);
        let (project, task) = project_task(&c, root.path());
        let other = ok(send(
            &c,
            json!({"type":"tasks.create","projectId":project,"title":"Other task"}),
        ))["task"]["id"]
            .clone();
        ok(send(&c, start(&task, "codex", "Inspect")));
        (task, other)
    };
    let c = open(home.path(), &api);
    let overview = ok(send(&c, json!({"type":"tasks.overview","taskId":task})))["overview"].clone();
    assert_eq!(overview["git"]["available"], false, "{overview}");
    assert_eq!(overview["truncated"], false);
    let agents = overview["subagents"].as_array().unwrap();
    assert_eq!(agents.len(), 2, "{overview}");
    assert_eq!(
        (
            &agents[0]["id"],
            &agents[0]["state"],
            &agents[0]["messages"]
        ),
        (&json!("other"), &json!("unknown"), &json!([]))
    );
    assert_eq!(agents[1]["id"], "review");
    assert_eq!(agents[1]["provider"], "codex");
    assert_eq!(agents[1]["name"], "Reviewer");
    assert_eq!(agents[1]["state"], "completed");
    assert_eq!(
        agents[1]["messages"],
        json!([{"role":"user","text":"Check edits"},{"role":"assistant","text":"Checked"}])
    );
    let contents: Vec<_> = history(&c, &task).into_iter().map(|m| m.1).collect();
    assert_eq!(contents, ["Inspect", "Parent reply"]);
    let other = ok(send(&c, json!({"type":"tasks.overview","taskId":other})));
    assert_eq!(other["overview"]["subagents"], json!([]));
}

#[test]
fn codex_and_claude_subagents_stay_visible_after_a_full_page_of_antigravity_events() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        let repeats = if c.provider == ProviderId::Antigravity {
            256
        } else {
            1
        };
        for _ in 0..repeats {
            let agent = json!({"type":"subagent","agent":{"id":"review","state":"started"}});
            emit(e, agent).unwrap();
        }
        emit(e, json!({"type":"result","status":"success"})).unwrap();
        completed(c)
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    for provider in ["codex", "claude", "antigravity"] {
        ok(send(&c, start(&task, provider, "Inspect")));
    }
    let overview = ok(send(&c, json!({"type":"tasks.overview","taskId":task})))["overview"].clone();
    assert_eq!(overview["truncated"], false);
    let providers: Vec<_> = overview["subagents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["provider"].clone())
        .collect();
    assert_eq!(providers, [json!("claude"), json!("codex")]);
}

#[test]
fn commits_exact_prompt_nul_deltas_events_and_usage_before_publication() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    const TEXT: &str = "left\0middle\0right";
    let prompt = "request with \0 preserved";
    let api = fixture(|c, _, e| {
        emit(e, json!({"type":"session","sessionId":"codex-native-1"})).unwrap();
        emit(e, json!({"type":"text_delta","text":TEXT})).unwrap();
        let usage = json!({"inputTokens":7,"outputTokens":3,"totalTokens":10});
        emit(e, json!({"type":"result","status":"success","usage":usage})).unwrap();
        finished(
            c,
            json!({"outcome":"completed","sessionId":"codex-native-1","exitCode":0,"evidence":"provider_result"}),
        )
    });
    // At each publication, read back through the public commands what a client could see.
    let observed = Arc::new(Mutex::new(vec![]));
    let c = open_with(home.path(), &api, Arc::new(NativeContext), {
        let observed = observed.clone();
        move |c, e| {
            let Some(task) = e["taskId"].as_str() else {
                return;
            };
            let deltas: Vec<Value> = stored_events(c, task)
                .into_iter()
                .filter(|s| s["kind"] == "turn.text.delta")
                .map(|s| s["payload"]["text"].clone())
                .collect();
            let kind = e["type"].as_str().unwrap().to_owned();
            observed
                .lock()
                .unwrap()
                .push((kind, history(c, task), deltas));
        }
    });
    let (_, task) = project_task(&c, root.path());
    let turn = ok(send(&c, start(&task, "codex", prompt)))["turn"].clone();
    assert_eq!(api.calls()[0].prompt, prompt);
    assert_eq!(turn["deliveryState"], "delivered");
    assert_eq!(turn["outcome"], "completed");
    let user = ("user".to_owned(), prompt.to_owned());
    let assistant = ("assistant".to_owned(), TEXT.to_owned());
    let observed = observed.lock().unwrap();
    let at = |kind: &str| observed.iter().find(|o| o.0 == kind).unwrap();
    assert!(at("turn.prepared").1.contains(&user));
    assert_eq!(at("turn.text.delta").1, [user.clone(), assistant.clone()]);
    assert_eq!(at("turn.text.delta").2, [json!(TEXT)]);
    assert_eq!(history(&c, &task), [user, assistant]);
    let usage = ok(send(
        &c,
        json!({"type":"providers.usage","provider":"codex"}),
    ));
    assert_eq!(
        usage["usage"]["recordedTotals"],
        json!({"inputTokens":7,"outputTokens":3,"totalTokens":10})
    );
}

#[test]
fn rejects_mismatched_probes_unadvertised_models_and_roots_that_resolve_from_cwd() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, _| completed(c));
    let c = open(home.path(), &api);
    let (project, task) = project_task(&c, root.path());
    let relative = json!({"type":"projects.create","rootPath":"relative\\workspace","name":"Must reject relative roots"});
    assert_eq!(code(&send(&c, relative)), "PROJECT_ROOT_NOT_ABSOLUTE");
    let mut unknown = start(&task, "antigravity", "model rejection");
    unknown["model"] = json!("not-advertised");
    assert_eq!(code(&send(&c, unknown)), "MODEL_UNSUPPORTED");
    let invalid_root = if cfg!(windows) {
        "/synthetic/path"
    } else {
        "relative\\workspace"
    };
    sql(home.path())
        .execute(
            "UPDATE projects SET root_path=? WHERE id=?",
            [invalid_root, &project],
        )
        .unwrap();
    let at_cwd = send(&c, start(&task, "codex", "must not dispatch at CWD"));
    assert_eq!(code(&at_cwd), "PROJECT_ROOT_NOT_ABSOLUTE");

    let (other_home, other_root) = (tempdir().unwrap(), tempdir().unwrap());
    let mismatched = Arc::new(Fixture {
        probe: Box::new(|p| {
            let mut v = probe(p);
            v["provider"] = json!(if p == ProviderId::Claude {
                "codex"
            } else {
                "claude"
            });
            v
        }),
        ..Fixture::with(|c, _, _| completed(c))
    });
    let other = open(other_home.path(), &mismatched);
    let (_, other_task) = project_task(&other, other_root.path());
    let wrong = send(&other, start(&other_task, "codex", "wrong probe provider"));
    assert_eq!(code(&wrong), "PROVIDER_PROTOCOL");
    assert!(api.calls().is_empty() && mismatched.calls().is_empty());
    assert_eq!(count(&sql(home.path()), "SELECT count(*) FROM turns"), 0);
}

struct Packets(Mutex<Vec<String>>);
impl ContextApi for Packets {
    fn prepare_handoff(
        &self,
        _: &Connection,
        input: HandoffInput,
    ) -> std::result::Result<CommanderHandoff, String> {
        let mut requests = self.0.lock().unwrap();
        requests.push(input.current_request.clone());
        let n = requests.len();
        Ok(serde_json::from_value(json!({
            "id":format!("handoff-{n}"),"taskId":input.task_id,"sourceTurnId":input.source_turn_id,
            "targetProvider":input.target_provider,"targetModel":input.target_model,
            "packet":{"packetOrdinal":n},"status":"ready","createdAt":now(),
            "dispatchText":format!("packet-{n}: {}",input.current_request),
        }))
        .unwrap())
    }
}

#[test]
fn resumes_only_the_latest_same_provider_session_and_rebuilds_handoffs_when_switching_back() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        let session = c
            .session_id
            .clone()
            .unwrap_or_else(|| format!("{}-session-{}", c.provider, c.n));
        emit(e, json!({"type":"session","sessionId":session})).unwrap();
        emit(e, json!({"type":"result","status":"success"})).unwrap();
        finished(
            c,
            json!({"outcome":"completed","sessionId":session,"exitCode":0,"evidence":"provider_result"}),
        )
    });
    let packets = Arc::new(Packets(Mutex::default()));
    let c = open_with(home.path(), &api, packets.clone(), |_, _| {});
    let (_, task) = project_task(&c, root.path());
    let initial = ok(send(&c, start(&task, "codex", "initial request")))["turn"]["id"].clone();
    assert_eq!(api.calls()[0].session_id, None);
    let resume = |provider: &str, prompt: &str| {
        send(
            &c,
            json!({"type":"turns.resume","taskId":task,"sourceTurnId":initial,"provider":provider,"prompt":prompt}),
        )
    };
    let other_provider = resume("claude", "must not resume another provider's session");
    assert_eq!(code(&other_provider), "SESSION_NOT_RESUMABLE");
    assert_eq!(api.calls().len(), 1);
    let resumed = ok(resume("codex", "new follow-up input"))["turn"]["id"].clone();
    let calls = api.calls();
    assert_eq!(calls[1].session_id.as_deref(), Some("codex-session-1"));
    assert_eq!(calls[1].prompt, "new follow-up input");
    let stale = resume("codex", "stale source must not run");
    assert_eq!(code(&stale), "STALE_SOURCE_TURN");
    assert_eq!(api.calls().len(), 2);
    let handoff = |source: &Value, provider: &str, prompt: &str| {
        let command = json!({"type":"turns.handoff","sourceTurnId":source,"provider":provider,"prompt":prompt});
        ok(send(&c, command))["turn"]["id"].clone()
    };
    let switched = handoff(&resumed, "claude", "move to Claude");
    handoff(&switched, "codex", "move back to Codex");
    let calls = api.calls();
    assert_eq!(
        (calls[2].provider, calls[2].prompt.as_str()),
        (ProviderId::Claude, "packet-1: move to Claude")
    );
    assert_eq!(
        (calls[3].provider, calls[3].prompt.as_str()),
        (ProviderId::Codex, "packet-2: move back to Codex")
    );
    assert_eq!((&calls[2].session_id, &calls[3].session_id), (&None, &None));
    assert_eq!(
        *packets.0.lock().unwrap(),
        ["move to Claude", "move back to Codex"]
    );
    let user: Vec<_> = history(&c, &task)
        .into_iter()
        .filter(|m| m.0 == "user")
        .map(|m| m.1)
        .collect();
    assert_eq!(
        user,
        [
            "initial request",
            "new follow-up input",
            "move to Claude",
            "move back to Codex"
        ]
    );
}

#[test]
fn counts_each_chat_turn_once_across_retries_providers_missing_usage_and_restart() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        let usage = [
            json!({"inputTokens":9,"outputTokens":4,"cachedInputTokens":3,"thinkingTokens":2,"totalTokens":18}),
            json!({"inputTokens":10,"outputTokens":5,"cachedInputTokens":8,"thinkingTokens":3}),
            json!({"inputTokens":4}),
        ]
        .get(c.n - 1)
        .cloned();
        if let Some(usage) = usage {
            emit(e, json!({"type":"usage","usage":usage})).unwrap();
            emit(e, json!({"type":"result","status":"success","usage":usage})).unwrap();
        }
        completed(c)
    });
    let task = {
        let c = open(home.path(), &api);
        let (project, task) = project_task(&c, root.path());
        let request = start(&task, "codex", "start");
        let first =
            ok(send_as(&c, "usage-request-1", request.clone(), &flag()))["turn"]["id"].clone();
        ok(send_as(&c, "usage-request-1", request.clone(), &flag()));
        assert_eq!(api.calls().len(), 1);
        let second = ok(send(
            &c,
            json!({"type":"turns.handoff","sourceTurnId":first,"provider":"claude","prompt":"switch"}),
        ))["turn"]["id"]
            .clone();
        let third = ok(send(&c, start(&task, "claude", "partial telemetry")))["turn"]["id"].clone();
        let db = sql(home.path());
        for (turn, started, ended) in [
            (
                &first,
                "2024-01-01T00:00:00.000Z",
                "2024-01-01T00:00:02.000Z",
            ),
            (
                &second,
                "2024-01-01T00:00:03.000Z",
                "2024-01-01T00:00:06.000Z",
            ),
            (
                &third,
                "2024-01-01T00:00:06.000Z",
                "2024-01-01T00:00:08.000Z",
            ),
        ] {
            db.execute(
                "UPDATE turns SET started_at=?,finished_at=? WHERE id=?",
                params![started, ended, turn.as_str()],
            )
            .unwrap();
        }
        let other = ok(send(
            &c,
            json!({"type":"tasks.create","projectId":project,"title":"Other chat"}),
        ))["task"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let usage = |c: &Commander| {
            ok(send(c, json!({"type":"tasks.usage","taskId":other})))["tokenUsage"].clone()
        };
        let unused = json!({"tokens":null,"reportedTurns":0});
        let empty = usage(&c);
        assert_eq!(
            (
                &empty["totalTokens"],
                &empty["turnCount"],
                &empty["reportedTurns"]
            ),
            (&json!(0), &json!(0), &json!(0))
        );
        for metric in ["input", "output", "cachedInput"] {
            assert_eq!(empty[metric], unused);
        }
        assert_eq!(empty["outputRate"], Value::Null);
        ok(send(&c, start(&other, "codex", "start")));
        let unreported = usage(&c);
        assert_eq!(
            (
                &unreported["totalTokens"],
                &unreported["turnCount"],
                &unreported["reportedTurns"]
            ),
            (&Value::Null, &json!(1), &json!(0))
        );
        for metric in ["input", "output", "cachedInput"] {
            assert_eq!(unreported[metric], unused);
        }
        assert_eq!(unreported["outputRate"], Value::Null);
        task
    };
    let c = open(home.path(), &api);
    for kind in ["tasks.get", "tasks.usage"] {
        let usage = ok(send(&c, json!({"type":kind,"taskId":task})))["tokenUsage"].clone();
        assert_eq!(
            usage,
            json!({"turnCount":3,"reportedTurns":2,"totalTokens":33,
                "input":{"tokens":23,"reportedTurns":3},"output":{"tokens":9,"reportedTurns":2},
                "cachedInput":{"tokens":11,"reportedTurns":2},
                "outputRate":{"tokensPerSecond":1.8,"measuredTurns":2}}),
            "{kind}"
        );
    }
}

#[test]
fn blocks_uncertain_delivery_until_reconciled_and_never_replays_a_saved_prompt() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, _| {
        if c.n == 1 {
            finished(
                c,
                json!({"outcome":"uncertain","evidence":"missing_terminal_record"}),
            )
        } else {
            completed(c)
        }
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    let prompts = || {
        api.calls()
            .into_iter()
            .map(|c| c.prompt)
            .collect::<Vec<_>>()
    };
    let command = start(&task, "codex", "possibly delivered");
    let first = ok(send_as(&c, "uncertain-turn", command.clone(), &flag()))["turn"].clone();
    assert_eq!(
        (&first["deliveryState"], &first["outcome"]),
        (&json!("uncertain"), &json!("uncertain"))
    );
    ok(send_as(&c, "uncertain-turn", command, &flag()));
    assert_eq!(prompts(), ["possibly delivered"]);
    let blocked = send(&c, start(&task, "codex", "retry"));
    assert_eq!(code(&blocked), "RECONCILIATION_REQUIRED");
    assert_eq!(prompts(), ["possibly delivered"]);
    let reconciled = ok(send(
        &c,
        json!({"type":"turns.reconcile","turnId":first["id"],"resolution":"not-delivered",
            "evidence":"Provider process was confirmed absent before accepting input."}),
    ));
    assert_eq!(reconciled["turn"]["deliveryState"], "not-delivered");
    assert_eq!(prompts(), ["possibly delivered"]);
    let retry = ok(send(
        &c,
        start(&task, "codex", "explicit new input after reconciliation"),
    ));
    assert_eq!(retry["turn"]["outcome"], "completed");
    assert_eq!(
        prompts(),
        [
            "possibly delivered",
            "explicit new input after reconciliation"
        ]
    );
}

// The TS client callback could throw; the Rust publisher is infallible and the server queue drops
// events for slow or gone clients (commander-server slow_subscriber test). What remains here is
// durability, idempotent duplicates and rollback of a failed prepare write.
#[test]
fn keeps_committed_events_and_rolls_back_a_failed_prepare_write() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        emit(e, json!({"type":"text_delta","text":"durable"})).unwrap();
        emit(e, json!({"type":"result","status":"success"})).unwrap();
        completed(c)
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    let command = start(&task, "codex", "callback failure");
    let done = ok(send_as(&c, "callback-failure", command.clone(), &flag()));
    assert_eq!(done["turn"]["outcome"], "completed");
    assert!(kinds(&c, &task).contains(&"turn.text.delta".into()));
    ok(send_as(&c, "callback-failure", command, &flag()));
    assert_eq!(api.calls().len(), 1);

    sql(home.path())
        .execute_batch(
            "CREATE TRIGGER reject_prepared_event BEFORE INSERT ON events WHEN NEW.kind='turn.prepared'
            BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END",
        )
        .unwrap();
    let prompt = "must not dispatch without durable receipt";
    let failed = send_as(
        &c,
        "failed-prepared-write",
        start(&task, "codex", prompt),
        &flag(),
    );
    assert_eq!(code(&failed), "COMMAND_FAILED");
    assert_eq!(api.calls().len(), 1);
    let db = sql(home.path());
    let turns_for = "SELECT count(*) FROM turns WHERE request_id='failed-prepared-write'";
    assert_eq!(count(&db, turns_for), 0);
    let messages_for = format!("SELECT count(*) FROM messages WHERE content='{prompt}'");
    assert_eq!(count(&db, &messages_for), 0);
    db.execute_batch("DROP TRIGGER reject_prepared_event")
        .unwrap();
    ok(send_as(
        &c,
        "failed-prepared-write",
        start(&task, "codex", prompt),
        &flag(),
    ));
    assert_eq!(api.calls().len(), 2);
}

#[test]
fn stream_storage_failure_is_uncertain_and_needs_a_human_resolution_before_another_send() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        if c.n == 1 {
            // The commit failure is reported back to the provider; delivery was still observed.
            let _ = emit(e, json!({"type":"text_delta","text":"not committed"}));
        }
        completed(c)
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    sql(home.path())
        .execute_batch(
            "CREATE TRIGGER reject_delta_event BEFORE INSERT ON events WHEN NEW.kind='turn.text.delta'
            BEGIN SELECT RAISE(ABORT,'fixture stream storage failure'); END",
        )
        .unwrap();
    let turn = ok(send(&c, start(&task, "codex", "stream with storage fault")))["turn"].clone();
    assert_eq!(
        (&turn["deliveryState"], &turn["outcome"]),
        (&json!("delivered"), &json!("uncertain"))
    );
    let roles: Vec<_> = history(&c, &task).into_iter().map(|m| m.0).collect();
    assert_eq!(roles, ["user"]);
    assert!(!kinds(&c, &task).contains(&"turn.text.delta".into()));
    let resend = send(&c, start(&task, "codex", "do not blindly resend"));
    assert_eq!(code(&resend), "RECONCILIATION_REQUIRED");
    assert_eq!(api.calls().len(), 1);
    let reconciled = ok(send(
        &c,
        json!({"type":"turns.reconcile","turnId":turn["id"],"resolution":"delivered",
            "evidence":"A provider delta callback was observed before the local write failed."}),
    ));
    assert_eq!(reconciled["turn"]["deliveryState"], "delivered");
    let stored = turns(&c, &task);
    assert_eq!(
        (&stored[0]["id"], &stored[0]["reconciledAsDelivered"]),
        (&turn["id"], &json!(true))
    );
    let fresh = send(
        &c,
        start(&task, "codex", "fresh start after delivered reconciliation"),
    );
    assert_eq!(code(&fresh), "RESUME_OR_HANDOFF_REQUIRED");
    assert_eq!(api.calls().len(), 1);
    let handoff = ok(send(
        &c,
        json!({"type":"turns.handoff","sourceTurnId":turn["id"],"provider":"claude",
            "prompt":"Inspect prior delivery and continue"}),
    ));
    assert_eq!(handoff["turn"]["outcome"], "completed");
    ok(send(
        &c,
        start(&task, "claude", "A new, independent request"),
    ));
    assert_eq!(api.calls().len(), 3);
}

#[test]
fn shares_one_root_across_chats_with_one_writer_and_stops_only_the_requested_turn() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, cancel, _| until_cancelled(c, cancel));
    let seen = Arc::default();
    let primary = open_with(home.path(), &api, Arc::new(NativeContext), recorder(&seen));
    let peer = open(home.path(), &api);
    let (project, reader) = project_task(&primary, root.path());
    let writer = |title: &str, profile: &str| {
        ok(send(
            &primary,
            json!({"type":"tasks.create","projectId":project,"title":title,"permissionProfile":profile}),
        ))["task"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let (first, second) = (writer("First", "workspace-write"), writer("Second", "auto"));
    let run = |c: &Commander, task: &str, cancel: &Arc<AtomicBool>| {
        send_as(c, &id(), start(task, "codex", task), cancel)
    };
    let reader_cancel = flag();
    thread::scope(|s| {
        let writing = s.spawn(|| run(&primary, &first, &flag()));
        let reading = s.spawn(|| run(&primary, &reader, &reader_cancel));
        wait_for(|| api.calls().len() == 2);
        assert_eq!(code(&run(&primary, &reader, &flag())), "PROJECT_BUSY");
        assert_eq!(code(&run(&primary, &second, &flag())), "PROJECT_BUSY");
        assert_eq!(code(&run(&peer, &second, &flag())), "PROJECT_BUSY");
        let update = |field: &str, value: Value| {
            send(
                &primary,
                json!({"type":"tasks.update","taskId":second,field:value}),
            )
        };
        ok(update("unread", json!(true)));
        assert_eq!(code(&update("title", json!("Renamed"))), "PROJECT_BUSY");
        let first_turn = seen
            .lock()
            .unwrap()
            .iter()
            .find(|e: &&Value| e["type"] == "turn.prepared" && e["taskId"] == first.as_str())
            .unwrap()["turnId"]
            .clone();
        let stop = ok(send(
            &peer,
            json!({"type":"turns.stop","turnId":first_turn}),
        ));
        assert_eq!(stop["stopRequested"], true);
        let written = ok(writing.join().unwrap());
        assert_eq!(written["turn"]["outcome"], "cancelled");
        // A wrongly scoped stop would reach the reader within one monitor poll.
        thread::sleep(Duration::from_millis(300));
        assert!(!reading.is_finished());
        assert_eq!(code(&run(&peer, &second, &flag())), "PROJECT_BUSY");
        let rename = json!({"type":"projects.update","projectId":project,"name":"Renamed"});
        assert_eq!(code(&send(&primary, rename.clone())), "PROJECT_BUSY");
        reader_cancel.store(true, Ordering::Release);
        let read = ok(reading.join().unwrap());
        assert_eq!(read["turn"]["outcome"], "cancelled");
        ok(send(&peer, rename));
    });
}

#[test]
fn cross_client_stop_and_caller_cancellation_reach_only_the_selected_turn() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let stopped = Arc::new(Mutex::new(Vec::<String>::new()));
    let api = fixture({
        let stopped = stopped.clone();
        move |c, cancel, _| {
            let result = until_cancelled(c, cancel);
            stopped.lock().unwrap().push(c.prompt.clone());
            result
        }
    });
    let seen = Arc::default();
    let primary = open_with(home.path(), &api, Arc::new(NativeContext), recorder(&seen));
    let other_client = open_commander(home.path(), Arc::new(|_| {})).unwrap();
    let (_, first) = project_task(&primary, root.path());
    let (_, second) = project_task(&primary, root.path());
    let first_cancel = flag();
    let is_stopped = |prompt: &str| stopped.lock().unwrap().iter().any(|p| p == prompt);
    let running = |prompt: &str| api.calls().iter().any(|c| c.prompt == prompt);
    thread::scope(|s| {
        let cancelled = s.spawn(|| {
            send_as(
                &primary,
                &id(),
                start(&first, "codex", "cancel this task"),
                &first_cancel,
            )
        });
        wait_for(|| running("cancel this task"));
        let remote = "stop this task from another client";
        let stopped_remotely = s.spawn(|| send(&primary, start(&second, "codex", remote)));
        wait_for(|| running(remote));
        first_cancel.store(true, Ordering::Release);
        wait_for(|| is_stopped("cancel this task"));
        assert!(!is_stopped(remote));
        let second_turn = seen
            .lock()
            .unwrap()
            .iter()
            .find(|e: &&Value| e["type"] == "turn.prepared" && e["taskId"] == second.as_str())
            .unwrap()["turnId"]
            .clone();
        let stop = ok(send(
            &other_client,
            json!({"type":"turns.stop","turnId":second_turn}),
        ));
        assert_eq!(stop["stopRequested"], true);
        for result in [cancelled.join().unwrap(), stopped_remotely.join().unwrap()] {
            assert_eq!(ok(result)["turn"]["outcome"], "cancelled");
        }
        assert!(is_stopped(remote));
    });
}

// New coverage (no TS counterpart by name): a Stop recorded between preparation and submission,
// from the caller or from another request, must win atomically and never reach the provider.
#[test]
fn stop_before_submission_never_reaches_the_provider() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, _| completed(c));
    let c = open_with(home.path(), &api, Arc::new(NativeContext), |c, e| {
        if e["type"] == "turn.prepared" && e["requestId"] == "stopped-by-peer" {
            ok(send(c, json!({"type":"turns.stop","turnId":e["turnId"]})));
        }
    });
    let (_, task) = project_task(&c, root.path());
    let cancelled = flag();
    cancelled.store(true, Ordering::Release);
    for (request, cancel) in [
        ("cancelled-by-caller", cancelled),
        ("stopped-by-peer", flag()),
    ] {
        let turn = ok(send_as(
            &c,
            request,
            start(&task, "codex", "never sent"),
            &cancel,
        ))["turn"]
            .clone();
        assert_eq!(
            (&turn["outcome"], &turn["deliveryState"]),
            (&json!("cancelled"), &json!("not-delivered")),
            "{request}"
        );
    }
    assert!(api.calls().is_empty());
    let stops = kinds(&c, &task)
        .into_iter()
        .filter(|k| k == "turn.stop-requested")
        .count();
    assert_eq!(stops, 2);
    let next = ok(send(&c, start(&task, "codex", "explicit new input")));
    assert_eq!(next["turn"]["outcome"], "completed");
    assert_eq!(api.calls().len(), 1);
}

// The crash image is the real database as left mid-turn (provider entered, lease held), copied
// with VACUUM INTO; only the owner pid is rewritten to model what restart finds.
#[test]
fn recovers_a_dead_owner_as_uncertain_never_an_unknown_one_and_never_replays() {
    let (home, root, crashed) = (tempdir().unwrap(), tempdir().unwrap(), tempdir().unwrap());
    let blocked = fixture(|c, cancel, _| until_cancelled(c, cancel));
    let c = open(home.path(), &blocked);
    let (_, task) = project_task(&c, root.path());
    let cancel = flag();
    thread::scope(|s| {
        let turn = s.spawn(|| {
            send_as(
                &c,
                &id(),
                start(&task, "codex", "crash window prompt"),
                &cancel,
            )
        });
        wait_for(|| blocked.calls().len() == 1);
        crash_image(home.path(), crashed.path());
        cancel.store(true, Ordering::Release);
        ok(turn.join().unwrap());
    });
    drop(c);
    let owner = |pid: u32| set_owner(crashed.path(), pid);
    let replay = fixture(|c, _, _| completed(c));
    let retry = start(&task, "codex", "automatic retry must be blocked");

    // inspect_process(1) is Unknown: unreadable is not proof that the owner died.
    owner(1);
    {
        let c = open(crashed.path(), &replay);
        let turn = &turns(&c, &task)[0];
        assert_eq!(
            (&turn["deliveryState"], &turn["outcome"]),
            (&json!("submitting"), &Value::Null)
        );
        assert!(!kinds(&c, &task).contains(&"turn.recovered".into()));
        assert_eq!(code(&send(&c, retry.clone())), "PROJECT_BUSY");
    }

    owner(dead_pid());
    let c = open(crashed.path(), &replay);
    let stored = turns(&c, &task);
    assert_eq!(stored.len(), 1);
    assert_eq!(
        (&stored[0]["deliveryState"], &stored[0]["outcome"]),
        (&json!("uncertain"), &json!("uncertain"))
    );
    assert!(kinds(&c, &task).contains(&"turn.recovered".into()));
    assert_eq!(code(&send(&c, retry)), "RECONCILIATION_REQUIRED");
    assert!(replay.calls().is_empty());
}

#[test]
fn pstack_opt_in_survives_restart_and_creation_retries_are_checked() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, _| completed(c));
    let create = json!({"type":"projects.create","rootPath":root.path()});
    {
        let c = open(home.path(), &api);
        let plain = ok(send(&c, create.clone()));
        assert_eq!(plain["project"]["pstackEnabled"], false);
        let mut enabled = create.clone();
        enabled["pstackEnabled"] = json!(true);
        let enabled = ok(send_as(&c, "enabled", enabled, &flag()));
        assert_eq!(enabled["project"]["pstackEnabled"], true);
        let changed = send_as(&c, "enabled", create, &flag());
        assert_eq!(code(&changed), "IDEMPOTENCY_CONFLICT");
    }
    let c = open(home.path(), &api);
    let mut flags: Vec<_> = ok(send(&c, json!({"type":"projects.list"})))["projects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["pstackEnabled"].as_bool().unwrap())
        .collect();
    flags.sort();
    assert_eq!(flags, [false, true]);
}

#[test]
fn validates_configured_executables_before_saving_and_keeps_missing_absolute_paths() {
    let home = tempdir().unwrap();
    let api = Arc::new(Fixture {
        probe: Box::new(|p| {
            let mut v = probe(p);
            v["installed"] = json!(false);
            v["authentication"] = json!("unknown");
            v["models"] = json!([]);
            v
        }),
        ..Fixture::with(|c, _, _| completed(c))
    });
    let c = open(home.path(), &api);
    let configure = |exe: &str| {
        send(
            &c,
            json!({"type":"providers.configure","provider":"codex","executable":exe}),
        )
    };
    let saved = || -> Value {
        let json: String = sql(home.path())
            .query_row(
                "SELECT settings_json FROM provider_configs WHERE provider='codex'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        serde_json::from_str(&json).unwrap()
    };
    let missing = std::env::temp_dir()
        .join("commander missing provider")
        .join("codex.exe");
    let missing = missing.to_str().unwrap();
    ok(configure(missing));
    assert_eq!(saved(), json!({"executable":missing}));
    ok(configure("codex"));
    assert_eq!(saved(), json!({"executable":"codex"}));
    let spaced = std::env::temp_dir().join("codex.exe --unsafe");
    let mut invalid = vec![
        "relative/codex.exe",
        "codex --unsafe",
        "C:codex.exe",
        "codex\0.exe",
        spaced.to_str().unwrap(),
    ];
    if cfg!(windows) {
        invalid.push("\\rooted\\codex.exe");
    }
    for exe in invalid {
        assert_eq!(
            code(&configure(exe)),
            "INVALID_PROVIDER_EXECUTABLE",
            "{exe:?}"
        );
        assert_eq!(saved(), json!({"executable":"codex"}));
    }
    assert_eq!(
        *api.probed.lock().unwrap(),
        [Some(missing.to_owned()), Some("codex".to_owned())]
    );
}

#[test]
fn provider_status_reports_the_last_sent_route() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = Arc::new(Fixture {
        probe: Box::new(|p| {
            let mut v = probe(p);
            v["capabilities"]["reasoningEfforts"] = json!(["high"]);
            v
        }),
        ..Fixture::with(|c, _, _| completed(c))
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    let route = || {
        ok(send(
            &c,
            json!({"type":"providers.probe","provider":"codex"}),
        ))
    };
    assert!(route()["provider"].get("lastRoute").is_none());
    let mut turn = start(&task, "codex", "remember me");
    turn["model"] = json!("fixture-model");
    turn["reasoningEffort"] = json!("high");
    ok(send(&c, turn));
    assert_eq!(
        route()["provider"]["lastRoute"],
        json!({"model":"fixture-model","reasoningEffort":"high"})
    );
}

#[test]
fn keeps_what_an_auto_turn_used_without_ever_sending_it_back() {
    let home = tempdir().unwrap();
    let root = tempdir().unwrap();
    let api = fixture(|call, _, e| {
        if call.n == 1 {
            let route = json!({"type":"route","model":"reported-model","reasoningEffort":"medium"});
            emit(e, route).unwrap();
        }
        completed(call)
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    ok(send(&c, start(&task, "codex", "First")));
    ok(send(&c, start(&task, "codex", "Second")));
    drop(c);
    let c = open(home.path(), &api);
    let used = json!({"model":"reported-model","reasoningEffort":"medium"});
    let turns = turns(&c, &task);
    assert_eq!(turns[0]["used"], used);
    assert_eq!(turns[0]["model"], Value::Null);
    assert_eq!(turns[0].get("reasoningEffort"), None);
    assert_eq!(turns[1].get("used"), None);
    assert!(kinds(&c, &task).contains(&"turn.route".to_owned()));
    let sent: Vec<_> = api.calls().into_iter().map(|c| c.model).collect();
    assert_eq!(sent, [None, None]);
}

#[test]
fn stores_clean_display_prompt_and_issue_while_dispatching_full_prompt() {
    let (home, root) = (tempdir().unwrap(), tempdir().unwrap());
    let api = fixture(|c, _, e| {
        emit(e, json!({"type":"text_delta","text":"ok"})).unwrap();
        emit(e, json!({"type":"result","status":"success"})).unwrap();
        completed(c)
    });
    let c = open(home.path(), &api);
    let (_, task) = project_task(&c, root.path());
    let full = "System boilerplate\nSource: https://github.com/example/demo/issues/42\nTitle\n\nBody\n\nNote: Keep it small";
    let issue = json!({"repo":"example/demo","number":42,"title":"Title"});
    ok(send(
        &c,
        json!({
            "type": "turns.start",
            "taskId": task,
            "provider": "codex",
            "prompt": full,
            "displayPrompt": "Keep it small",
            "githubIssue": issue
        }),
    ));
    ok(send(
        &c,
        json!({
            "type": "turns.start",
            "taskId": task,
            "provider": "codex",
            "prompt": "full issue only",
            "displayPrompt": "",
            "githubIssue": {"repo":"example/demo","number":9}
        }),
    ));
    ok(send(
        &c,
        json!({
            "type": "turns.start",
            "taskId": task,
            "provider": "codex",
            "prompt": "fallback prompt",
            "displayPrompt": ""
        }),
    ));

    let calls = api.calls();
    assert_eq!(calls[0].prompt, full);
    assert_eq!(calls[1].prompt, "full issue only");
    assert_eq!(calls[2].prompt, "fallback prompt");

    let db = sql(home.path());
    let dispatch: String = db
        .query_row(
            "SELECT dispatch_text FROM turns WHERE task_id=? ORDER BY ordinal LIMIT 1",
            [&task],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(dispatch, full);

    let messages = ok(send(&c, json!({"type":"history.get","taskId":task})))["messages"]
        .as_array()
        .unwrap()
        .clone();
    let users: Vec<_> = messages.iter().filter(|m| m["role"] == "user").collect();
    assert_eq!(users[0]["content"], "Keep it small");
    assert_eq!(users[0]["issue"], issue);
    assert_eq!(users[1]["content"], "");
    assert_eq!(
        users[1]["issue"],
        json!({"repo":"example/demo","number":9})
    );
    assert_eq!(users[2]["content"], "fallback prompt");
    assert!(users[2].get("issue").is_none());

    // Malformed legacy metadata must never break history reads.
    db.execute(
        "UPDATE messages SET metadata_json='{\"githubIssue\":{\"bad\":true}}' WHERE task_id=? AND ordinal=1",
        [&task],
    )
    .unwrap();
    let legacy = ok(send(&c, json!({"type":"history.get","taskId":task})))["messages"]
        .as_array()
        .unwrap()
        .clone();
    assert!(legacy[0].get("issue").is_none());
}
