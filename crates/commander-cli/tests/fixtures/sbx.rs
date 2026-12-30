//! Native sbx fixture. State lives next to the executable across Commander invocations.
use std::{env, fs};

fn main() {
    assert!(env::var_os("VIBEINATOR_HOME").is_none());
    assert!(env::var_os("OPENAI_API_KEY").is_none());
    let dir = env::current_exe().unwrap().parent().unwrap().to_owned();
    let input: Vec<_> = env::args().skip(1).collect();
    assert_eq!(input[0], "--no-input");
    assert!(!input.iter().any(|a| a == "--cloud"));
    if dir.join("signed-out").exists() {
        eprintln!("error: not signed in to Docker");
        std::process::exit(1);
    }
    let args = &input[1..];
    let flag = |name: &str| &args[args.iter().position(|v| v == name).unwrap() + 1];
    let record = |name: &str| {
        assert!(name.starts_with("commander-"));
        assert!(name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-'));
        dir.join(format!("{name}.sandbox"))
    };
    match args[0].as_str() {
        "ls" => {
            assert_eq!(args[1], "--quiet");
            for file in fs::read_dir(&dir).unwrap().flatten() {
                let path = file.path();
                if path.extension().is_some_and(|ext| ext == "sandbox") {
                    println!("{}", path.file_stem().unwrap().to_str().unwrap());
                }
            }
        }
        "run" if dir.join("no-policy").exists() => {
            eprintln!("error: global network policy has not been initialized");
            std::process::exit(1);
        }
        "run" => {
            let name = flag("--name");
            let path = record(name);
            assert!(args.iter().any(|a| a == "--detach"));
            if path.exists() {
                let data = fs::read_to_string(&path).unwrap();
                fs::write(path, data.replace("stopped", "running")).unwrap();
            } else {
                assert_eq!(flag("--skills"), "off");
                let root = if args.iter().any(|a| a == "codex") {
                    assert!(!args.iter().any(|a| a == "--template"));
                    flag("codex")
                } else {
                    assert_eq!(flag("--publish"), "8080");
                    assert_eq!(flag("--template"), "alpine");
                    flag("shell")
                };
                fs::write(path.with_extension("workspace"), root).unwrap();
                assert!(std::path::Path::new(root).join(".git").is_file());
                let count = dir.join("runs");
                let n = fs::read_to_string(&count)
                    .unwrap_or_default()
                    .parse::<usize>()
                    .unwrap_or_default()
                    + 1;
                fs::write(count, n.to_string()).unwrap();
                fs::write(path, format!("running {}", 30000 + n)).unwrap();
            }
            println!("{name}");
        }
        "inspect" => {
            let name = &args[1];
            assert_eq!(args[2], "--json");
            let info = fs::read_to_string(record(name)).unwrap();
            let state = info.split_whitespace().next().unwrap();
            let workspace = fs::read_to_string(record(name).with_extension("workspace")).unwrap();
            let workspace = workspace.replace('\\', "\\\\").replace('"', "\\\"");
            let n = info.split_whitespace().nth(1).unwrap();
            println!(
                r#"{{"id":"00000000-0000-4000-8000-0000000{n}","name":"{name}","state":"{state}","workspace":"{workspace}"}}"#
            );
        }
        "port" => {
            assert_eq!(args[1], "ls");
            assert_eq!(args[3], "--json");
            let info = fs::read_to_string(record(&args[2])).unwrap();
            let port = info.split_whitespace().nth(1).unwrap();
            println!(r#"[{{"host_port":{port},"sandbox_port":8080,"host_ip":"127.0.0.1"}}]"#);
        }
        "stop" => {
            let path = record(&args[1]);
            let info = fs::read_to_string(&path).unwrap();
            fs::write(path, info.replace("running", "stopped")).unwrap();
        }
        "rm" => {
            assert_eq!(args[1], "--force");
            fs::remove_file(record(&args[2])).unwrap();
        }
        "secret" => {
            assert_eq!(args[1..5], ["ls", "--quiet", "--service", "openai"]);
            if args[5] == "--sandbox" && record(&args[6]).exists() && dir.join("secret").exists() {
                println!("openai")
            }
        }
        "exec" if args[1] == "--no-progress" => {
            assert!(fs::read_to_string(record(&args[2]))
                .unwrap()
                .starts_with("running"));
            if args[3] == "pwd" {
                println!("/guest/workspace");
                return;
            }
            assert_eq!(args[3], "codex");
            match args[4].as_str() {
                "--version" => println!("codex-cli 0.135.0"),
                "login" if dir.join("no-auth").exists() => std::process::exit(1),
                "login" => assert_eq!(args[5], "status"),
                "debug" => println!("[]"),
                _ => panic!("unexpected probe"),
            }
        }
        "exec" if args[1] == "-i" => {
            assert_eq!(args[2], "--no-progress");
            assert!(fs::read_to_string(record(&args[3]))
                .unwrap()
                .starts_with("running"));
            assert_eq!(args[4..], ["codex", "app-server", "--listen", "stdio://"]);
            app_server(&format!("session-{}", args[3]));
        }
        "exec" => {
            assert!(fs::read_to_string(record(&args[1]))
                .unwrap()
                .starts_with("running"));
            match args[2].as_str() {
                "wait-for-stop" => {
                    fs::write(dir.join("active"), "").unwrap();
                    for _ in 0..500 {
                        if fs::read_to_string(record(&args[1]))
                            .unwrap_or_default()
                            .starts_with("stopped")
                        {
                            std::process::exit(143);
                        }
                        std::thread::sleep(std::time::Duration::from_millis(20));
                    }
                    panic!("command never stopped");
                }
                "fail" => std::process::exit(17),
                "sh" => {
                    assert_eq!(args[3], "-c");
                    assert_eq!(args.last().unwrap(), "server");
                    fs::write(dir.join("service"), "started").unwrap();
                }
                _ => println!("{}", args[2..].join("|")),
            }
        }
        other => panic!("unexpected sbx verb {other}"),
    }
}

/// The part of the Codex app-server protocol that a sandboxed turn uses.
fn app_server(session: &str) {
    let mut lines = std::io::stdin().lines().map(Result::unwrap);
    let send = |line: &str| println!("{line}");
    while let Some(line) = lines.next() {
        let is = |method: &str| line.contains(&format!(r#""method":"{method}""#));
        let text = |text: &str| line.contains(&format!(r#""text":"{text}""#));
        if is("initialize") {
            send(r#"{"id":1,"result":{}}"#);
        } else if is("thread/start") || is("thread/resume") {
            assert!(line.contains(r#""cwd":"/guest/workspace""#));
            assert!(line.contains(r#""sandbox":"read-only""#));
            if is("thread/resume") {
                assert!(line.contains(&format!(r#""threadId":"{session}""#)));
            }
            send(&format!(
                r#"{{"id":2,"result":{{"thread":{{"id":"{session}"}}}}}}"#
            ));
        } else if is("turn/start") {
            send(r#"{"id":3,"result":{"turn":{"id":"t"}}}"#);
            if text("approval") {
                send(
                    r#"{"id":9,"method":"item/commandExecution/requestApproval","params":{"command":"ls"}}"#,
                );
                assert!(lines.next().unwrap().contains(r#""decision":"decline""#));
            } else {
                send(&format!(
                    r#"{{"method":"item/completed","params":{{"threadId":"{session}","item":{{"type":"agentMessage","id":"a","text":"guest smoke passed"}}}}}}"#
                ));
            }
            send(&format!(
                r#"{{"method":"turn/completed","params":{{"threadId":"{session}","turn":{{"id":"t","status":"completed"}}}}}}"#
            ));
        }
    }
}
