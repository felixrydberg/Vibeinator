use commander_core::process_runtime::resolve_executable;
use serde_json::Value;
use std::{env, fs, path::Path, process::Command};

#[test]
fn isolated_sandboxes_survive_cli_restarts_and_keep_worktrees() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("bin");
    let project = dir.path().join("project");
    let home = dir.path().join("home");
    for path in [&bin, &project, &home] {
        fs::create_dir(path).unwrap();
    }
    let sbx = bin.join(format!("sbx{}", env::consts::EXE_SUFFIX));
    assert!(Command::new("rustc")
        .args(["--edition=2021", "tests/fixtures/sbx.rs", "-o"])
        .arg(&sbx)
        .status()
        .unwrap()
        .success());
    let git = resolve_executable("git", &Default::default()).unwrap();
    let path = env::join_paths([bin.as_path(), Path::new(&git).parent().unwrap()]).unwrap();
    fs::write(
        project.join(".commander-sandbox.json"),
        r#"{"template":"alpine","ports":[8080]}"#,
    )
    .unwrap();
    for args in [
        &["init", "-b", "main"][..],
        &["add", "."],
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-m",
            "fixture",
        ],
    ] {
        let out = Command::new(&git)
            .current_dir(&project)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
    }
    // An `sbx` that a project puts on PATH must never run on the host.
    let planted = project.join(sbx.file_name().unwrap());
    fs::copy(&sbx, &planted).unwrap();
    let path =
        env::join_paths([project.clone()].into_iter().chain(env::split_paths(&path))).unwrap();
    let cli = |args: &[&str], code: i32| {
        let sep = args.iter().position(|a| *a == "--").unwrap_or(args.len());
        let out = Command::new(env!("CARGO_BIN_EXE_commander"))
            .current_dir(&project)
            .env("VIBEINATOR_HOME", &home)
            .env("OPENAI_API_KEY", "fixture")
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("PATH", &path)
            .env_remove("CLEF_URL")
            .args(&args[..sep])
            .arg("--json")
            .args(&args[sep..])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(code), "{args:?} {out:?}");
        let stdout = String::from_utf8(out.stdout).unwrap();
        let reply: Value = serde_json::from_str(stdout.lines().last().unwrap()).unwrap();
        assert_eq!(
            reply["ok"],
            code == 0 || reply["value"]["turn"]["outcome"] == "failed",
            "{args:?} {reply}"
        );
        reply
    };
    let project_reply = cli(&["project", "create", "."], 0);
    let p = project_reply["value"]["project"]["id"].as_str().unwrap();
    let first = cli(
        &[
            "task",
            "create",
            p,
            "first",
            "--sandbox",
            "--template",
            "alpine",
            "--port",
            "8080",
        ],
        0,
    );
    let a = first["taskId"].as_str().unwrap();
    let record_path = fs::read_dir(home.join("sandboxes"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|ext| ext == "json"))
        .unwrap();
    let mut record: Value = serde_json::from_slice(&fs::read(&record_path).unwrap()).unwrap();
    assert_eq!(record["runtime"], "sbx");
    record["runtime"] = Value::from("unknown");
    fs::write(&record_path, record.to_string()).unwrap();
    let refused = cli(&["task", "sandbox", "remove", a], 1);
    assert!(refused["error"]["message"]
        .as_str()
        .unwrap()
        .contains("runtime is unavailable"));
    // Simulate reopening a sandbox created before records included the runtime.
    record.as_object_mut().unwrap().remove("runtime");
    fs::write(&record_path, record.to_string()).unwrap();
    assert_eq!(
        cli(&["task", "sandbox", "status", a], 0)["sandbox"]["name"],
        first["sandbox"]["name"]
    );
    let second = cli(&["task", "create", p, "second"], 0);
    let b = second["value"]["task"]["id"].as_str().unwrap();
    let sandbox = |verb: &str, id: &str| cli(&["task", "sandbox", verb, id], 0)["sandbox"].clone();
    let missing_policy = bin.join("no-policy");
    fs::write(&missing_policy, "").unwrap();
    let failure = cli(&["task", "sandbox", "create", b], 1);
    assert!(failure["error"]["message"]
        .as_str()
        .unwrap()
        .contains("sbx policy init"));
    fs::remove_file(missing_policy).unwrap();
    let other = sandbox("create", b);
    let workspace = bin.join(format!(
        "{}.workspace",
        first["sandbox"]["name"].as_str().unwrap()
    ));
    let original = fs::read(&workspace).unwrap();
    fs::write(&workspace, "unrelated").unwrap();
    cli(&["task", "sandbox", "remove", a], 1);
    fs::write(&workspace, original).unwrap();
    let initial = sandbox("status", a);
    assert_eq!(initial["state"], "running");
    assert_eq!(initial["name"], first["sandbox"]["name"]);
    assert_ne!(initial["name"], other["name"]);
    assert_ne!(initial["ports"], other["ports"]);
    let root = |id: &str| {
        std::path::PathBuf::from(
            cli(&["task", "show", id], 0)["value"]["task"]["worktreePath"]
                .as_str()
                .unwrap(),
        )
    };
    let source = root(a).join("uncommitted");
    cli(&["task", "worktree", "remove", a], 1);
    fs::write(&source, "keep").unwrap();
    assert!(!root(b).join("uncommitted").exists());
    let run = cli(
        &[
            "task",
            "sandbox",
            "exec",
            a,
            "--",
            "test",
            "two words",
            "--json",
        ],
        0,
    );
    assert_eq!(
        run["sandbox"]["stdout"].as_str().unwrap().trim(),
        "test|two words|--json"
    );
    cli(
        &["task", "sandbox", "exec", a, "--detach", "--", "server"],
        0,
    );
    assert!(bin.join("service").exists());
    cli(&["task", "sandbox", "exec", a, "--", "fail"], 17);
    std::thread::scope(|scope| {
        let pending =
            scope.spawn(|| cli(&["task", "sandbox", "exec", a, "--", "wait-for-stop"], 143));
        for _ in 0..250 {
            if bin.join("active").exists() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(bin.join("active").exists());
        assert_eq!(sandbox("status", a)["state"], "running");
        cli(&["task", "sandbox", "rebuild", a], 1);
        assert_eq!(sandbox("stop", a)["state"], "stopped");
        pending.join().unwrap();
    });
    cli(&["task", "sandbox", "create", a], 1);
    let marker = dir.path().join("host-fallback");
    cli(
        &[
            "task",
            "sandbox",
            "exec",
            a,
            "--",
            "git",
            "init",
            marker.to_str().unwrap(),
        ],
        1,
    );
    assert!(!marker.exists());
    assert_eq!(sandbox("status", b)["state"], "running");
    assert_eq!(sandbox("restart", a)["state"], "running");
    let no_auth = bin.join("no-auth");
    fs::write(&no_auth, "").unwrap();
    assert_eq!(
        cli(&["chat", a, "codex", "blocked"], 1)["error"]["code"],
        "PROVIDER_UNAUTHENTICATED"
    );
    fs::remove_file(no_auth).unwrap();
    let turn = cli(&["chat", a, "codex", "smoke"], 0);
    assert_eq!(turn["value"]["assistantText"], "guest smoke passed");
    let resumed = cli(
        &[
            "resume",
            a,
            turn["value"]["turn"]["id"].as_str().unwrap(),
            "codex",
            "again",
        ],
        0,
    );
    assert_eq!(resumed["value"]["turn"]["outcome"], "completed");
    let approval = cli(&["chat", b, "codex", "approval"], 1);
    assert_eq!(approval["value"]["turn"]["outcome"], "failed");
    // Another sandbox's turn leaves this session resumable, until the VM changes.
    let latest = cli(
        &[
            "resume",
            a,
            resumed["value"]["turn"]["id"].as_str().unwrap(),
            "codex",
            "again",
        ],
        0,
    );
    assert_eq!(latest["value"]["turn"]["outcome"], "completed");
    let resume = [
        "resume",
        a,
        latest["value"]["turn"]["id"].as_str().unwrap(),
        "codex",
        "again",
    ];
    let signed_out = bin.join("signed-out");
    fs::write(&signed_out, "").unwrap();
    cli(&["task", "sandbox", "remove", a], 1);
    fs::remove_file(signed_out).unwrap();
    assert_eq!(sandbox("status", a), initial);
    fs::remove_file(bin.join(format!("{}.sandbox", initial["name"].as_str().unwrap()))).unwrap();
    assert_eq!(sandbox("status", a)["state"], "missing");
    cli(&["task", "sandbox", "exec", a, "--", "test"], 1);
    let rebuilt = sandbox("rebuild", a);
    assert_eq!(rebuilt["state"], "running");
    assert_ne!(initial["ports"], rebuilt["ports"]);
    assert_eq!(cli(&resume, 1)["error"]["code"], "SESSION_NOT_RESUMABLE");
    sandbox("remove", a);
    assert_eq!(cli(&resume, 1)["error"]["code"], "SESSION_NOT_RESUMABLE");
    assert_eq!(fs::read_to_string(source).unwrap(), "keep");
    assert_eq!(sandbox("status", b)["name"], other["name"]);
    sandbox("remove", b);
    cli(&["task", "sandbox", "create", a, "--agent", "codex"], 0);
    assert_eq!(
        cli(&["chat", a, "codex", "kit"], 1)["error"]["code"],
        "PROVIDER_UNAUTHENTICATED"
    );
    fs::write(bin.join("secret"), "").unwrap();
    assert_eq!(
        cli(&["chat", a, "codex", "kit"], 0)["value"]["turn"]["outcome"],
        "completed"
    );
    sandbox("remove", a);
    cli(&["task", "worktree", "remove", b], 0);
    assert!(!project.join("runs").exists(), "the project's sbx ran");
    assert!(!fs::read_dir(bin)
        .unwrap()
        .flatten()
        .any(|entry| entry.path().extension().is_some_and(|ext| ext == "sandbox")));
}
