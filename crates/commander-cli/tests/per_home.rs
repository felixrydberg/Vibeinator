use serde_json::Value;
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command, Output, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

struct Home {
    dir: tempfile::TempDir,
    project: tempfile::TempDir,
    server: Option<Child>,
}

fn read(output: Output) -> Value {
    let stdout = String::from_utf8(output.stdout).unwrap();
    serde_json::from_str(stdout.lines().last().unwrap_or_default()).unwrap_or_else(|_| {
        panic!(
            "Bad CLI output {stdout:?}, stderr {:?}",
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

impl Home {
    fn new() -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            project: tempfile::tempdir().unwrap(),
            server: None,
        }
    }
    fn cli(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_commander"));
        let path = self.dir.path();
        cmd.current_dir(self.project.path())
            .env("VIBEINATOR_HOME", path)
            .env("HOME", path)
            .env("USERPROFILE", path)
            .env("CODEX_HOME", path.join("codex-home"))
            .env_remove("CLEF_URL")
            .env("PATH", path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .args(args)
            .arg("--json");
        cmd
    }
    fn ok(&self, args: &[&str]) -> Value {
        let output = self.cli(args).output().unwrap();
        let status = output.status;
        let reply = read(output);
        assert!(status.success() && reply["ok"] == true, "{args:?} {reply}");
        reply
    }
    fn fail(&self, args: &[&str]) -> Value {
        let output = self.cli(args).output().unwrap();
        assert!(!output.status.success());
        read(output)["error"]["code"].clone()
    }
    fn run_server(&mut self) {
        self.server = Some(self.cli(&["server", "run"]).spawn().unwrap());
        self.wait_for(|| {
            self.dir.path().join("runtime/server.json").is_file()
                && self
                    .cli(&["server", "status"])
                    .output()
                    .is_ok_and(|o| o.status.success() && read(o)["running"] == true)
        });
    }
    fn wait_for(&self, mut done: impl FnMut() -> bool) {
        let start = Instant::now();
        while !done() {
            assert!(
                start.elapsed() < Duration::from_secs(15),
                "timed out waiting for fixture"
            );
            sleep(Duration::from_millis(40));
        }
    }
    fn kill_owned_server(&mut self) {
        if let Some(mut child) = self.server.take() {
            let _ = child.kill();
            child.wait().unwrap();
        }
    }
    fn calls(&self) -> PathBuf {
        self.project.path().join("calls")
    }
    fn start_turn(&mut self) -> (Child, String, String) {
        self.start(&["example"], "send once")
    }
    fn start(&mut self, title: &[&str], prompt: &str) -> (Child, String, String) {
        let bin = self.dir.path();
        // The CLI runs without the user's PATH and home, where a version manager's `node` shim
        // cannot work, so the fixture names the real executable.
        let node = Command::new("node")
            .args(["-p", "process.execPath"])
            .output()
            .expect("Node.js is required for provider fixtures");
        let node = PathBuf::from(String::from_utf8(node.stdout).unwrap().trim());
        let script = bin.join("codex.mjs");
        fs::write(
            &script,
            r#"
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [command] = process.argv.slice(2);
if (command === "--version") console.log("codex 1.2.3");
if (command !== "app-server") process.exit();
const emit = (value) => console.log(JSON.stringify(value));
const at = { threadId: "fixture-session", turnId: "t" };
const end = () => emit({ method: "turn/completed", params: { ...at, turn: { id: "t", status: "completed" } } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (result) { appendFileSync("calls", result.decision + "\n"); end(); continue; }
  if (id === undefined) continue;
  if (method === "initialize") emit({ id, result: {} });
  else if (method === "thread/start") emit({ id, result: { thread: { id: at.threadId } } });
  else if (method === "turn/start") {
    appendFileSync("calls", "sent\n");
    emit({ id, result: { turn: { id: "t" } } });
    const prompt = params.input[0].text;
    if (prompt.includes("ask once"))
      emit({ id: 9, method: "item/commandExecution/requestApproval", params: { ...at, command: "npm test", reason: "Verify" } });
    else if (!prompt.includes("send once")) end();
  } else process.exit();
}
"#,
        )
        .unwrap();
        #[cfg(windows)]
        fs::write(
            bin.join("codex.cmd"),
            format!("@\"{}\" \"{}\" %*\r\n", node.display(), script.display()),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = bin.join("codex");
            let quote = |p: &PathBuf| p.display().to_string().replace('\'', r"'\''");
            fs::write(
                &path,
                format!(
                    "#!/bin/sh\nexec '{}' '{}' \"$@\"\n",
                    quote(&node),
                    quote(&script)
                ),
            )
            .unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
        self.run_server();
        let project = self.ok(&["project", "create", "."])["value"]["project"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let create = [&["task", "create", &project], title].concat();
        let task = self.ok(&create)["value"]["task"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut client = self.cli(&["chat", &task, "codex", prompt]).spawn().unwrap();
        self.wait_for(|| {
            if let Some(status) = client.try_wait().unwrap() {
                let stderr = std::io::read_to_string(client.stderr.take().unwrap()).unwrap();
                panic!("fixture exited early {status} {stderr}")
            }
            self.calls().exists()
        });
        let history = self.ok(&["history", "get", &task]);
        let first = &history["value"]["messages"][0];
        assert_eq!(first["content"], prompt);
        (client, task, first["turnId"].as_str().unwrap().into())
    }
}
impl Drop for Home {
    fn drop(&mut self) {
        self.kill_owned_server()
    }
}

#[test]
fn concurrent_cli_startup_and_offline_migration() {
    let home = Home::new();
    let children: Vec<_> = (0..6)
        .map(|_| home.cli(&["project", "list"]).spawn().unwrap())
        .collect();
    for child in children {
        let reply = read(child.wait_with_output().unwrap());
        assert_eq!(reply["ok"], true, "{reply}");
    }
    let lock = home.dir.path().join("runtime/server.lock");
    home.wait_for(|| !lock.exists());
    assert_eq!(home.ok(&["server", "status"])["running"], false);
    let start = home.ok(&["server", "start"]);
    let status = home.ok(&["server", "status"]);
    assert_eq!(status["status"]["lifecycle"], "daemon");
    assert_eq!(
        status["status"]["instanceId"],
        start["status"]["instanceId"]
    );
    assert!(!status.to_string().contains("token"));
    let rejected = home.fail(&["migrate", "offline.sqlite"]);
    home.ok(&["server", "stop"]);
    assert_eq!(rejected, "SERVER_BUSY");
    assert!(!lock.exists());
    fs::write(&lock, "{").unwrap();
    assert_eq!(
        home.fail(&["migrate", "offline.sqlite"]),
        "INVALID_SERVER_STATE"
    );
}

#[test]
fn other_client_reads_committed_history_and_stops_busy_turn() {
    let mut home = Home::new();
    let (client, task, turn) = home.start_turn();
    assert_eq!(
        home.fail(&["chat", &task, "codex", "conflicting"]),
        "PROJECT_BUSY"
    );
    assert_eq!(home.ok(&["stop", &turn])["value"]["stopRequested"], true);
    let result = read(client.wait_with_output().unwrap());
    assert_eq!(result["value"]["turn"]["outcome"], "cancelled", "{result}");
    let events = home.ok(&["events", "get", &task]);
    assert!(events["value"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "turn.stop-requested"));
    home.ok(&["server", "stop"]);
}

#[test]
fn another_client_lists_and_answers_a_permission_request() {
    let mut home = Home::new();
    let create = ["example", "--permission-profile", "workspace-write"];
    let (client, task, turn) = home.start(&create, "ask once");
    let list = |args: &[&str]| home.ok(args)["value"]["approvals"].clone();
    home.wait_for(|| list(&["approvals", "list"]) != serde_json::json!([]));
    let approval = list(&["approvals", "list"])[0].clone();
    assert_eq!(
        (&approval["turnId"], &approval["target"]),
        (&Value::from(turn), &Value::from("npm test"))
    );
    let id = approval["id"].as_str().unwrap();
    let answered = home.ok(&["approvals", "allow", id]);
    assert_eq!(answered["value"]["approval"]["state"], "allowed");
    assert_eq!(home.fail(&["approvals", "decline", id]), "APPROVAL_CLOSED");
    let result = read(client.wait_with_output().unwrap());
    assert_eq!(result["value"]["turn"]["outcome"], "completed", "{result}");
    assert_eq!(fs::read_to_string(home.calls()).unwrap(), "sent\naccept\n");
    assert_eq!(list(&["approvals", "list"]), serde_json::json!([]));
    assert_eq!(list(&["approvals", "list", &task])[0]["decidedBy"], "user");
    home.ok(&["server", "stop"]);
}

#[test]
fn crash_rejects_pending_request_and_never_resends() {
    let mut home = Home::new();
    let (client, task, turn) = home.start_turn();
    home.kill_owned_server();
    let error = read(client.wait_with_output().unwrap());
    assert_eq!(error["error"]["code"], "SERVER_DISCONNECTED", "{error}");
    let task_state = home.ok(&["task", "show", &task]);
    assert_eq!(
        task_state["value"]["turns"][0]["deliveryState"],
        "uncertain"
    );
    let events = home.ok(&["events", "get", &task]);
    assert!(events["value"]["events"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "turn.recovered"));
    assert_eq!(
        home.fail(&["chat", &task, "codex", "blocked"]),
        "RECONCILIATION_REQUIRED"
    );
    home.ok(&["reconcile", &turn, "failed", "fixture process interrupted"]);
    let reconciled = home.ok(&["task", "show", &task]);
    assert_eq!(reconciled["value"]["turns"][0]["outcome"], "failed");
    assert_eq!(fs::read_to_string(home.calls()).unwrap().lines().count(), 1);
}

#[test]
fn unknown_help_topic_is_rejected() {
    assert_eq!(Home::new().fail(&["help", "missing"]), "INVALID_INPUT");
}

#[test]
fn chat_without_a_model_repeats_the_last_one() {
    let mut home = Home::new();
    let (client, _, turn) = home.start_turn();
    home.ok(&["stop", &turn]);
    client.wait_with_output().unwrap();
    let project = home.ok(&["project", "list"])["value"]["projects"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let chat = |title: &str, extra: &[&str]| {
        let task = home.ok(&["task", "create", &project, title])["value"]["task"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let mut args = vec!["chat", &task, "codex", "go"];
        args.extend(extra);
        read(home.cli(&args).output().unwrap())["value"]["turn"]["model"].clone()
    };
    assert_eq!(chat("named", &["--model", "gpt-fixture"]), "gpt-fixture");
    assert_eq!(chat("unnamed", &[]), "gpt-fixture");
    home.ok(&["server", "stop"]);
}
