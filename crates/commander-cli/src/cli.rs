use commander_core::sandbox::{Action as SandboxAction, Config};
use commander_protocol::{parse_commander_command, CommanderCommand, CommanderServerLifecycle};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{absolute, PathBuf};

#[derive(Debug)]
pub enum Action {
    Dispatch(CommanderCommand),
    Sandbox {
        command: CommanderCommand,
        action: SandboxAction,
        config: Option<Config>,
    },
    Migrate(PathBuf),
    Start(u64),
    Run(CommanderServerLifecycle, u64),
    Status,
    Stop,
}

#[derive(Debug)]
pub struct Input {
    pub action: Action,
    pub json: bool,
}

fn route(spec: &str) -> Result<Value, String> {
    match spec.split_once(':') {
        Some(("", _) | (_, "")) => Err("Expected provider[:model]".into()),
        Some((provider, model)) => Ok(json!({ "provider":provider, "model":model })),
        None => Ok(json!({ "provider":spec })),
    }
}

fn count(value: &str) -> Result<u64, String> {
    value
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991 && !value.starts_with('+'))
        .ok_or_else(|| "Expected a non-negative safe integer".into())
}

fn option(name: &str, value: &str, command: &str) -> Result<(&'static str, Value), String> {
    let pair = match name {
        "sandbox" => ("sandbox", json!(true)),
        "agent" => ("agent", json!(value)),
        "template" => ("template", json!(value)),
        "port" => ("port", json!(value)),
        "detach" => ("detach", json!(true)),
        "after" if command == "history.get" => ("afterOrdinal", json!(count(value)?)),
        "after" => ("afterSequence", json!(count(value)?)),
        "limit" => ("limit", json!(count(value)?)),
        "days" => ("days", json!(count(value)?)),
        "tier" => ("tier", json!(count(value)?)),
        "max-chars" => ("maxChars", json!(count(value)?)),
        "idle-ms" => ("idleMs", json!(count(value)?)),
        "lifecycle" => ("lifecycle", json!(value)),
        "request-id" => ("requestId", json!(value)),
        "name" => ("name", json!(value)),
        "title" => ("title", json!(value)),
        "objective" => ("objective", json!(value)),
        "github" => (
            "githubRepo",
            json!(if value == "-" && command == "projects.update" {
                ""
            } else {
                value
            }),
        ),
        "kind" => ("kind", json!(value)),
        "seat" => ("kind", json!("seat")),
        "status" => ("status", json!(value)),
        "permission-profile" => ("permissionProfile", json!(value)),
        "finish-condition" => ("finishCondition", json!(value)),
        "pin" | "pinned-instruction" => ("pinnedInstruction", json!(value)),
        "pin-path" => ("pinnedPath", json!(value)),
        "clear-pin-path" => ("pinnedPath", Value::Null),
        "base" => ("baseBranch", json!(value)),
        "dry-run" => ("dryRun", json!(true)),
        "scope" => ("scope", json!(value)),
        "query" => ("query", json!(value)),
        "executable" => ("executable", json!(value)),
        "clear-executable" => ("executable", Value::Null),
        "refresh" => ("refresh", json!(true)),
        "model" => ("model", json!(value)),
        "recall" => ("recallHandoffId", json!(value)),
        "providers" => (
            "providers",
            json!(value
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()),
        ),
        "judge" if command == "panels.run" => ("judgeProvider", json!(value)),
        "judge-model" => ("judgeModel", json!(value)),
        "judge" => ("judge", route(value)?),
        "verifier" => ("verifier", route(value)?),
        "implementer" => ("implementer", route(value)?),
        "planners" | "fallbacks" => (
            if name == "planners" {
                "planners"
            } else {
                "fallbacks"
            },
            Value::Array(
                value
                    .split(',')
                    .map(|s| route(s.trim()))
                    .collect::<Result<_, _>>()?,
            ),
        ),
        "worktrees" | "use-worktrees" => ("useWorktrees", json!(true)),
        "pstack" => ("pstack", json!(true)),
        "allow-workspace-write" | "workspace-write" => ("allowWorkspaceWrite", json!(true)),
        "turn" => ("turnId", json!(value)),
        "thread" => ("answer", json!("allow-thread")),
        _ => return Err(format!("Unsupported option --{name}")),
    };
    Ok(pair)
}

pub fn parse(
    args: &[String],
    stdin: impl FnOnce() -> Result<String, String>,
) -> Result<Input, String> {
    let mut sandbox = None;
    let mut args = args.iter().map(String::as_str);
    let mut next = || args.next().unwrap_or("");
    // Positional fields are fixed. A trailing text field consumes all remaining words.
    let (command, fields, text, values, switches) = match next() {
        "" | "--help" | "help" => ("help", "", "topic", "", ""),
        "project" | "projects" => match next() {
            "list" => ("projects.list", "", "", "", ""),
            "add" | "create" => (
                "projects.create",
                "rootPath",
                "",
                "name objective github",
                "",
            ),
            "get" | "show" => ("projects.get", "projectId", "", "", ""),
            "doctor" => ("projects.doctor", "projectId", "", "", ""),
            "update" => (
                "projects.update",
                "projectId",
                "",
                "name objective github",
                "",
            ),
            _ => return Err("Unknown project command".into()),
        },
        "task" | "tasks" => match next() {
            "list" => ("tasks.list", "projectId", "", "status", ""),
            "add" | "create" => (
                "tasks.create",
                "projectId",
                "title",
                "objective finish-condition permission-profile pin pin-path kind template port agent",
                "seat sandbox",
            ),
            "get" | "show" => ("tasks.get", "taskId", "", "", ""),
            "usage" => ("tasks.usage", "taskId", "", "", ""),
            "overview" => ("tasks.overview", "taskId", "", "", ""),
            "diff" => ("tasks.diff", "taskId path", "", "", ""),
            "update" => (
                "tasks.update",
                "taskId",
                "",
                "title objective finish-condition status permission-profile pin pin-path",
                "clear-pin-path",
            ),
            "sandbox" => {
                let action = match next() {
                    "create" => SandboxAction::Create,
                    "status" => SandboxAction::Status,
                    "stop" => SandboxAction::Stop,
                    "restart" => SandboxAction::Restart,
                    "rebuild" => SandboxAction::Rebuild,
                    "remove" => SandboxAction::Remove,
                    "exec" => SandboxAction::Exec {
                        argv: vec![],
                        detach: false,
                    },
                    _ => return Err("Unknown sandbox command".into()),
                };
                let spec = match action {
                    SandboxAction::Create => (
                        "tasks.worktree.create",
                        "taskId",
                        "",
                        "base template port agent",
                        "",
                    ),
                    SandboxAction::Exec { .. } => ("tasks.get", "taskId", "", "", "detach"),
                    _ => ("tasks.get", "taskId", "", "", ""),
                };
                sandbox = Some(action);
                spec
            }
            "worktree" => match next() {
                "create" => ("tasks.worktree.create", "taskId", "", "base", ""),
                "status" => ("tasks.worktree.status", "taskId", "", "", ""),
                "remove" => ("tasks.worktree.remove", "taskId", "", "", "dry-run"),
                _ => return Err("Unknown worktree command".into()),
            },
            _ => return Err("Unknown task command".into()),
        },
        "history" => match next() {
            "get" | "show" => ("history.get", "taskId", "", "after limit", ""),
            "search" => ("history.search", "projectId", "query", "limit", ""),
            _ => return Err("Unknown history command".into()),
        },
        "events" if next() == "get" => ("events.get", "taskId", "", "after limit request-id", ""),
        "summary" | "summaries" => match next() {
            "get" => ("summaries.get", "kind id", "", "", ""),
            "refresh" => ("summaries.refresh", "kind id", "", "", ""),
            _ => return Err("Unknown summary command".into()),
        },
        "handoff" => match next() {
            "prepare" => (
                "handoffs.prepare",
                "taskId",
                "currentRequest",
                "max-chars",
                "",
            ),
            "send" => (
                "turns.handoff",
                "sourceTurnId provider",
                "prompt",
                "model",
                "",
            ),
            _ => return Err("Unknown handoff command".into()),
        },
        "recall" => (
            "recall.prepare",
            "taskId",
            "",
            "scope days query max-chars",
            "",
        ),
        "provider" | "providers" => match next() {
            "list" => ("providers.list", "", "", "", ""),
            "probe" => ("providers.probe", "provider", "", "", ""),
            "usage" => ("providers.usage", "provider", "", "", "refresh"),
            "configure" => (
                "providers.configure",
                "provider",
                "",
                "executable",
                "clear-executable",
            ),
            _ => return Err("Unknown provider command".into()),
        },
        "chat" => (
            "turns.start",
            "taskId provider",
            "prompt",
            "model recall",
            "",
        ),
        "continue" => (
            "turns.continue",
            "taskId provider",
            "prompt",
            "model recall",
            "",
        ),
        "resume" => (
            "turns.resume",
            "taskId sourceTurnId provider",
            "prompt",
            "model",
            "",
        ),
        "stop" => ("turns.stop", "turnId", "", "", ""),
        "approval" | "approvals" => match next() {
            "list" => ("approvals.list", "", "taskId", "", ""),
            "allow" => ("approvals.allow", "approvalId", "", "", "thread"),
            "decline" => ("approvals.decline", "approvalId", "", "", ""),
            _ => return Err("Unknown approvals command".into()),
        },
        "reconcile" => ("turns.reconcile", "turnId resolution", "evidence", "", ""),
        "panel" | "panels" => match next() {
            "run" => (
                "panels.run",
                "projectId",
                "prompt",
                "providers judge judge-model base",
                "worktrees",
            ),
            "show" | "get" => ("panels.get", "panelId", "", "", ""),
            "list" => ("panels.list", "projectId", "", "", ""),
            _ => return Err("Unknown panel command".into()),
        },
        "workflow" | "workflows" => match next() {
            "plan" => (
                "workflows.plan",
                "projectId",
                "title",
                "objective kind tier planners pin pinned-instruction finish-condition",
                "pstack worktrees use-worktrees",
            ),
            "implement" => (
                "workflows.implement",
                "taskId planTurnId",
                "",
                "implementer fallbacks",
                "allow-workspace-write workspace-write",
            ),
            "verify" => ("workflows.verify", "taskId", "", "verifier", ""),
            "synthesize" => ("workflows.synthesize", "taskId", "", "judge", ""),
            _ => return Err("Unknown workflow command".into()),
        },
        "artifacts" => ("artifacts.list", "taskId", "", "turn", ""),
        "decisions" => ("decisions.get", "taskId", "", "", ""),
        "migrate" => ("migrate", "source", "", "", ""),
        "server" => match next() {
            "start" => ("server.start", "", "", "idle-ms", ""),
            "run" => ("server.run", "", "", "idle-ms lifecycle", ""),
            "status" => ("server.status", "", "", "", ""),
            "stop" => ("server.stop", "", "", "", ""),
            _ => return Err("Unknown server command".into()),
        },
        _ => return Err("Unknown command. Run commander help for supported commands.".into()),
    };
    let mut raw = json!({"type":command});
    let mut supplied = HashSet::new();
    let mut positional = Vec::new();
    while let Some(arg) = args.next() {
        if arg == "--" {
            if let Some(SandboxAction::Exec { argv, .. }) = &mut sandbox {
                argv.extend(args.map(str::to_owned));
            } else {
                positional.extend(args);
            }
            break;
        }
        let Some(name) = arg.strip_prefix("--") else {
            positional.push(arg);
            continue;
        };
        let key = if name == "json" {
            "json"
        } else {
            let value = if switches.split_whitespace().any(|s| s == name) {
                ""
            } else if values.split_whitespace().any(|s| s == name) {
                args.next()
                    .filter(|v| !v.starts_with("--"))
                    .ok_or_else(|| format!("{arg} requires a value"))?
            } else {
                return Err(format!("Unsupported option {arg}"));
            };
            let (field, value) = option(name, value, command)?;
            raw[field] = value;
            field
        };
        if !supplied.insert(key) {
            return Err(format!(
                "{arg} may be specified once and conflicts with any alias"
            ));
        }
    }
    let mut positional = positional.into_iter();
    for field in fields.split_whitespace() {
        let value = positional
            .next()
            .ok_or_else(|| format!("Missing {field}"))?;
        raw[field] = if field == "rootPath" {
            json!(absolute(value).map_err(|e| e.to_string())?)
        } else {
            json!(value)
        };
    }
    let words = positional.as_slice();
    if text.is_empty() {
        if !words.is_empty() {
            return Err("Too many positional arguments".into());
        }
    } else if !words.is_empty() {
        raw[text] = json!(words.join(" "));
    } else if !matches!(command, "turns.continue" | "help" | "approvals.list") {
        if !matches!(text, "prompt" | "currentRequest") {
            return Err(format!("Missing {text}"));
        }
        raw[text] = json!(stdin()?);
    }
    let mut config = None;
    if command == "tasks.create" && supplied.contains("sandbox") {
        raw.as_object_mut().unwrap().remove("sandbox");
        sandbox = Some(SandboxAction::Create);
    }
    if supplied.contains("agent") || supplied.contains("template") || supplied.contains("port") {
        if !matches!(sandbox, Some(SandboxAction::Create)) {
            return Err("--agent, --template and --port require a sandbox".into());
        }
        let fields = raw.as_object_mut().unwrap();
        let template = fields.remove("template");
        let ports = fields
            .remove("port")
            .iter()
            .flat_map(|v| v.as_str().unwrap().split(','))
            .map(|s| {
                s.parse::<u16>()
                    .map_err(|_| "Expected comma-separated TCP ports")
            })
            .collect::<Result<Vec<_>, _>>()?;
        let explicit = Config {
            agent: fields
                .remove("agent")
                .map(|v| v.as_str().unwrap().to_owned()),
            template: template.map(|t| t.as_str().unwrap().to_owned()),
            ports,
        };
        explicit.validate()?;
        config = Some(explicit);
    }
    if let Some(SandboxAction::Exec { argv, detach }) = &mut sandbox {
        if argv.first().is_none_or(String::is_empty) {
            return Err("Expected -- <command> [arguments...]".into());
        }
        *detach = raw.as_object_mut().unwrap().remove("detach").is_some();
    }
    let idle = raw["idleMs"].as_u64().unwrap_or(30_000);
    let action = match command {
        "server.start" => Action::Start(idle),
        "server.run" => Action::Run(raw["lifecycle"].as_str().unwrap_or("daemon").parse()?, idle),
        "server.status" => Action::Status,
        "server.stop" => Action::Stop,
        "migrate" => Action::Migrate(PathBuf::from(raw["source"].as_str().unwrap())),
        _ => {
            match command {
                "workflows.plan" => {
                    let fields = raw.as_object_mut().unwrap();
                    fields.entry("objective").or_insert(json!(""));
                    fields.entry("useWorktrees").or_insert(json!(false));
                    fields.entry("pstack").or_insert(json!(false));
                }
                "workflows.implement" => {
                    if !supplied.contains("allowWorkspaceWrite") {
                        return Err(
                            "--allow-workspace-write is required before workflow implementation"
                                .into(),
                        );
                    }
                    raw.as_object_mut()
                        .unwrap()
                        .entry("fallbacks")
                        .or_insert(json!([]));
                }
                "approvals.allow" | "approvals.decline" => {
                    let default = if command == "approvals.allow" {
                        "allow-once"
                    } else {
                        "decline"
                    };
                    raw["type"] = json!("approvals.answer");
                    raw.as_object_mut()
                        .unwrap()
                        .entry("answer")
                        .or_insert(json!(default));
                }
                "summaries.get" | "summaries.refresh" => {
                    raw = json!({"type":command,"scope":{"kind":raw["kind"],"id":raw["id"]}})
                }
                _ => {}
            }
            let command = parse_commander_command(raw).map_err(|e| e.message)?;
            match sandbox {
                Some(action) => Action::Sandbox {
                    command,
                    action,
                    config,
                },
                None => Action::Dispatch(command),
            }
        }
    };
    Ok(Input {
        action,
        json: supplied.contains("json"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn command(args: &str) -> Result<Value, String> {
        let args = args
            .split_whitespace()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let Action::Dispatch(cmd) = parse(&args, || Ok("two\nlines".into()))?.action else {
            panic!()
        };
        Ok(json!(cmd))
    }
    #[test]
    fn sandbox_arguments_stay_local() {
        let input = |args: &str| {
            parse(
                &args
                    .split_whitespace()
                    .map(str::to_owned)
                    .collect::<Vec<_>>(),
                || unreachable!(),
            )
        };
        let Input {
            json: false,
            action:
                Action::Sandbox {
                    command,
                    action: SandboxAction::Exec { argv, detach: true },
                    ..
                },
        } = input("task sandbox exec t --detach -- npm test --json").unwrap()
        else {
            panic!()
        };
        assert_eq!(json!(command), json!({"type":"tasks.get","taskId":"t"}));
        assert_eq!(argv, ["npm", "test", "--json"]);
        let Action::Sandbox {
            command,
            config: Some(config),
            ..
        } = input("task create p my task --sandbox --template node:24 --port 3000,8000")
            .unwrap()
            .action
        else {
            panic!()
        };
        assert_eq!(
            json!(command),
            self::command("task create p my task").unwrap()
        );
        assert_eq!(config.ports, [3000, 8000]);
        for invalid in [
            "task sandbox exec t npm test",
            "task sandbox exec t --",
            "task create p title --template node",
            "task create p title --agent codex",
            "task sandbox create t --agent unknown",
            "task sandbox create t --agent claude --template node",
            "task sandbox create t --port 0",
            "task sandbox stop t --template node",
            "task sandbox create t --template node --port 65536",
        ] {
            assert!(input(invalid).is_err(), "{invalid}");
        }
    }

    #[test]
    fn reads_stdin_and_resolves_project_roots() {
        assert_eq!(
            command("chat t codex --json").unwrap()["prompt"],
            "two\nlines"
        );
        assert_eq!(
            command("chat t codex -- --json").unwrap()["prompt"],
            "--json"
        );
        assert!(std::path::Path::new(
            command("project create .").unwrap()["rootPath"]
                .as_str()
                .unwrap()
        )
        .is_absolute());
        assert_eq!(command("task diff t src/path").unwrap()["path"], "src/path");
        assert_eq!(
            command("task update t --clear-pin-path").unwrap()["pinnedPath"],
            Value::Null
        );
    }
    #[test]
    fn answers_approvals_and_never_widens_a_decline() {
        for (args, answer) in [
            ("approvals allow a", "allow-once"),
            ("approvals allow a --thread", "allow-thread"),
            ("approvals decline a", "decline"),
        ] {
            assert_eq!(
                command(args).unwrap(),
                json!({"type":"approvals.answer","approvalId":"a","answer":answer})
            );
        }
        assert_eq!(
            command("approvals list").unwrap(),
            json!({"type":"approvals.list"})
        );
        assert_eq!(command("approvals list t").unwrap()["taskId"], "t");
    }
    #[test]
    fn rejects_invalid_and_conflicting_flags() {
        for args in [
            "approvals decline a --thread",
            "approvals allow",
            "task overview t --root .",
            "project list --json --json",
            "workflow implement t p --implementer codex",
            "task update t --pin-path x --clear-pin-path",
            "workflow plan p title --kind bug --tier 1 --planners codex,codex",
            "server run --idle-ms -1",
            "server start --lifecycle daemon",
        ] {
            assert!(command(args).is_err(), "{args}")
        }
    }
    // Ported from apps/commander/src/cli.test.ts. Slices keep words with spaces and empty values.
    fn parse_args(args: &[&str]) -> Result<(Value, bool), String> {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let input = parse(&args, || Ok(String::new()))?;
        let Action::Dispatch(cmd) = input.action else {
            panic!("{args:?}")
        };
        Ok((json!(cmd), input.json))
    }
    #[test]
    fn accepts_one_literal_diff_path_and_never_a_caller_root() {
        assert_eq!(
            parse_args(&["task", "overview", "task-1", "--json"]).unwrap(),
            (json!({"type":"tasks.overview","taskId":"task-1"}), true)
        );
        assert_eq!(
            parse_args(&["task", "diff", "task-1", "--", "--source file"]).unwrap(),
            (
                json!({"type":"tasks.diff","taskId":"task-1","path":"--source file"}),
                false
            )
        );
        for args in [
            &["task", "overview", "task-1", "--cwd", "."][..],
            &["task", "diff", "task-1"],
            &["task", "diff", "task-1", "../outside"],
        ] {
            assert!(parse_args(args).is_err(), "{args:?}");
        }
        let unsupported = parse_args(&["project", "list", "--nope"]).unwrap_err();
        assert!(unsupported.contains("Unsupported option"), "{unsupported}");
    }
    #[test]
    fn exposes_readable_help_topics() {
        use commander_core::help::get_commander_help;
        let names = |topic| {
            get_commander_help(Some(topic))
                .commands
                .into_iter()
                .map(|c| c.name)
                .collect::<Vec<_>>()
        };
        assert!(get_commander_help(None).commands.len() > 10);
        assert_eq!(names("history"), ["history get", "history search"]);
        assert_eq!(
            names("workflow"),
            [
                "workflow plan",
                "workflow implement",
                "workflow verify",
                "workflow synthesize"
            ]
        );
        assert!(names("missing").is_empty());
    }
    #[test]
    fn parses_workflow_routes_and_preserves_explicit_options() {
        let (planned, json) = parse_args(&[
            "workflow",
            "plan",
            "project-1",
            "Ship",
            "it",
            "--objective",
            "",
            "--kind",
            "feature",
            "--tier",
            "2",
            "--planners",
            "codex:gpt-5,claude:sonnet",
            "--pstack",
            "--worktrees",
            "--json",
        ])
        .unwrap();
        assert!(json);
        assert_eq!(
            planned,
            json!({"type":"workflows.plan","projectId":"project-1","title":"Ship it","objective":"",
                "kind":"feature","tier":2,"planners":[{"provider":"codex","model":"gpt-5"},
                {"provider":"claude","model":"sonnet"}],"pstack":true,"useWorktrees":true})
        );
        let implement = [
            "workflow",
            "implement",
            "task-1",
            "turn-1",
            "--implementer",
            "codex",
        ];
        let approved = [
            &implement[..],
            &["--allow-workspace-write", "--fallbacks", "claude:sonnet"],
        ]
        .concat();
        assert_eq!(
            parse_args(&approved).unwrap().0,
            json!({"type":"workflows.implement","taskId":"task-1","planTurnId":"turn-1",
                "implementer":{"provider":"codex"},"allowWorkspaceWrite":true,
                "fallbacks":[{"provider":"claude","model":"sonnet"}]})
        );
        let unapproved = parse_args(&implement).unwrap_err();
        assert!(unapproved.contains("--allow-workspace-write is required"));
        assert_eq!(
            parse_args(&["workflow", "verify", "task-1", "--verifier", "codex:gpt-5"])
                .unwrap()
                .0,
            json!({"type":"workflows.verify","taskId":"task-1",
                "verifier":{"provider":"codex","model":"gpt-5"}})
        );
        assert_eq!(
            parse_args(&["workflow", "synthesize", "task-1", "--judge", "claude"])
                .unwrap()
                .0,
            json!({"type":"workflows.synthesize","taskId":"task-1","judge":{"provider":"claude"}})
        );
        let duplicate = parse_args(&[
            "workflow",
            "plan",
            "project-1",
            "Title",
            "--kind",
            "feature",
            "--tier",
            "1",
            "--planners",
            "codex, codex",
        ])
        .unwrap_err();
        assert!(duplicate.contains("duplicate providers"), "{duplicate}");
    }
    #[test]
    fn routes_require_explicit_permission() {
        let input=command("workflow implement t plan --implementer codex:m --allow-workspace-write --fallbacks claude,antigravity:n").unwrap();
        assert_eq!(input["implementer"]["model"], "m");
        assert_eq!(input["fallbacks"][1]["model"], "n");
        assert_eq!(input["allowWorkspaceWrite"], true);
    }
}
