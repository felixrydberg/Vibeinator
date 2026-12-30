mod cli;
mod format;

use cli::{Action, Input};
use commander_core::{
    help::get_commander_help,
    process_runtime::{inspect_process, ProcessPresence},
    providers::validate_provider_model,
    storage::{importer::import_legacy, open_store, resolve_commander_home},
};
use commander_protocol::{
    commander::{CommanderResult, CommanderValue},
    CommanderCommand, CommanderServerLifecycle as Lifecycle, ServerProtocolError,
};
use commander_server::{
    connect_or_start, inspect_server, offline_guard, run_server, stop_server, Client,
};
use serde_json::json;
use std::{
    io::{self, IsTerminal, Read},
    path::Path,
    process::ExitCode,
};

fn stdin() -> Result<String, String> {
    let mut prompt = String::new();
    if !io::stdin().is_terminal() {
        io::stdin()
            .read_to_string(&mut prompt)
            .map_err(|e| e.to_string())?;
    }
    if prompt.is_empty() {
        return Err("Provide prompt text or pipe it through stdin".into());
    }
    Ok(prompt)
}

fn migrate(source: &Path, json: bool) -> Result<(), Box<dyn std::error::Error>> {
    let db = open_store(None)?;
    let mut owners=db.prepare("SELECT owner_pid FROM projects WHERE owner_pid IS NOT NULL UNION SELECT owner_pid FROM owner_leases")?;
    for pid in owners.query_map([], |r| r.get::<_, u32>(0))? {
        if inspect_process(pid?) != ProcessPresence::Dead {
            return Err(
                "Stop Commander clients with active or unknown project owners before importing."
                    .into(),
            );
        }
    }
    let counts = import_legacy(&db, source)?;
    if json {
        println!("{}", json!({"ok":true,"command":"migrate","counts":counts}))
    } else {
        println!(
            "Imported {} projects, {} tasks, {} turns, and {} messages.",
            counts.projects, counts.tasks, counts.turns, counts.messages
        )
    }
    Ok(())
}

/// `chat` without `--model` repeats the last model and effort sent to that provider.
async fn use_last_route(
    home: &std::path::Path,
    client: &mut Client,
    command: &mut CommanderCommand,
) -> Result<(), ServerProtocolError> {
    let CommanderCommand::TurnsStart {
        task_id,
        provider,
        model: model @ None,
        reasoning_effort: effort @ None,
        ..
    } = command
    else {
        return Ok(());
    };
    let task = sandbox_task(
        client,
        CommanderCommand::TasksGet {
            task_id: task_id.clone(),
        },
    )
    .await?;
    if commander_core::sandbox::configured(home, &task)
        .map_err(|e| ServerProtocolError::new("SANDBOX_FAILED", e))?
    {
        return Ok(());
    }
    let probe = CommanderCommand::ProvidersProbe {
        provider: *provider,
    };
    // A failed probe is left for the turn itself to report.
    let CommanderResult::Ok {
        value: CommanderValue::Provider { provider: status },
        ..
    } = client
        .dispatch(probe, |_| {}, std::future::pending())
        .await?
    else {
        return Ok(());
    };
    let Some(last) = status.last_route else {
        return Ok(());
    };
    // A model the provider no longer lists falls back to the provider default.
    if last
        .model
        .as_ref()
        .is_some_and(|m| !validate_provider_model(status.provider, m, &status.models))
    {
        return Ok(());
    }
    *model = last.model;
    *effort = last.reasoning_effort.filter(|e| {
        status
            .capabilities
            .reasoning_efforts
            .as_ref()
            .is_some_and(|supported| supported.contains(e))
    });
    Ok(())
}

async fn sandbox_task(
    client: &mut Client,
    command: CommanderCommand,
) -> Result<Box<commander_protocol::CommanderTask>, ServerProtocolError> {
    match client
        .dispatch(command, |_| {}, std::future::pending())
        .await?
    {
        CommanderResult::Ok {
            value: CommanderValue::Task { task, .. } | CommanderValue::Worktree { task, .. },
            ..
        } => Ok(task),
        CommanderResult::Err { error, .. } => {
            Err(ServerProtocolError::new("SANDBOX_FAILED", error.message))
        }
        _ => Err(ServerProtocolError::new(
            "INVALID_RESPONSE",
            "Expected a task",
        )),
    }
}

async fn execute_sandbox(
    home: &Path,
    command: CommanderCommand,
    action: commander_core::sandbox::Action,
    config: Option<commander_core::sandbox::Config>,
    json: bool,
) -> Result<u8, ServerProtocolError> {
    use commander_core::sandbox;
    use CommanderCommand::{TasksCreate, TasksGet, TasksWorktreeCreate};
    let (lookup, base_branch) = match command {
        TasksWorktreeCreate {
            task_id,
            base_branch,
        } => (TasksGet { task_id }, base_branch),
        TasksCreate { ref project_id, .. } if !project_id.starts_with("commander:project:") => {
            return Err(ServerProtocolError::new(
                "INVALID_INPUT",
                "Sandbox creation requires a local project",
            ))
        }
        other => (other, None),
    };
    let mut client = connect_or_start(home, Lifecycle::OnDemand, 0).await?;
    let mut task = sandbox_task(&mut client, lookup).await?;
    let task_id = task.id.clone();
    let failure = |reason: String| {
        ServerProtocolError::new("SANDBOX_FAILED", format!("Task {task_id}: {reason}"))
    };
    if matches!(action, sandbox::Action::Create) {
        if task.archived_at.is_some()
            || !task.project_id.starts_with("commander:project:")
            || !task.id.starts_with("commander:task:")
        {
            return Err(failure(
                "Sandbox creation requires an active task in a local project".into(),
            ));
        }
        task = sandbox_task(
            &mut client,
            TasksWorktreeCreate {
                task_id: task_id.clone(),
                base_branch,
            },
        )
        .await
        .map_err(|e| failure(e.message))?;
    }
    // `sbx` must not be resolved from the project, so the runtime needs its root.
    let lookup = CommanderCommand::ProjectsGet {
        project_id: task.project_id.clone(),
    };
    let project = match client
        .dispatch(lookup, |_| {}, std::future::pending())
        .await?
    {
        CommanderResult::Ok {
            value: CommanderValue::ProjectWithTasks { project, .. },
            ..
        } => project,
        CommanderResult::Err { error, .. } => return Err(failure(error.message)),
        _ => return Err(failure("Expected a project".into())),
    };
    let _ = client.shutdown(true).await;
    let report = sandbox::run(home, &task, Path::new(&project.root_path), action, config)
        .await
        .map_err(failure)?;
    let code = report.exit_code.unwrap_or(0);
    if json {
        println!(
            "{}",
            json!({"ok":code==0,"taskId":task_id,"sandbox":report})
        );
    } else {
        eprintln!("Task {task_id} · {} · {}", report.name, report.state);
        for port in report.ports {
            eprintln!("{port}");
        }
        print!("{}", report.stdout);
        eprint!("{}", report.stderr);
        if report.truncated {
            eprintln!("Sandbox output truncated.");
        }
    }
    Ok(u8::try_from(code).unwrap_or(1))
}

async fn execute(input: Input) -> Result<u8, ServerProtocolError> {
    let Input { action, json } = input;
    let home = resolve_commander_home(None);
    match action {
        Action::Dispatch(CommanderCommand::Help { topic }) => {
            let help = get_commander_help(topic.as_deref());
            if help.commands.is_empty() {
                return Err(ServerProtocolError::new(
                    "INVALID_INPUT",
                    "No help available for that topic",
                ));
            }
            if json {
                println!("{}", json!(help))
            } else {
                println!("{}\nUsage: {}\n\nCommands:", help.summary, help.usage);
                for item in help.commands {
                    println!("  {}\n      {}", item.usage, item.summary)
                }
            }
        }
        Action::Dispatch(mut command) => {
            let signal = tokio::signal::ctrl_c();
            tokio::pin!(signal);
            let mut client = tokio::select! {
                biased;
                _=&mut signal=>return Ok(130),
                result=connect_or_start(&home,Lifecycle::OnDemand,0)=>result?,
            };
            let mut interrupted = false;
            tokio::select! {
                biased;
                _=&mut signal=>return Ok(130),
                result=use_last_route(&home,&mut client, &mut command)=>result?,
            }
            let response = client
                .dispatch(command, |e| format::event(e, json), async {
                    let _ = signal.await;
                    interrupted = true;
                })
                .await;
            if response.is_ok() {
                let _ = client.shutdown(true).await;
            }
            if interrupted {
                if let Ok(result) = response {
                    format::result(&result, json);
                }
                return Ok(130);
            }
            return Ok(format::result(&response?, json));
        }
        Action::Sandbox {
            command,
            action,
            config,
        } => {
            use commander_core::sandbox::Action as Verb;
            let exec = matches!(action, Verb::Exec { .. });
            // Killing `sbx` may not stop its daemon from starting the VM, so hold the lock.
            let finish = matches!(action, Verb::Create | Verb::Rebuild | Verb::Restart);
            let run = execute_sandbox(&home, command, action, config, json);
            tokio::pin!(run);
            return tokio::select! {
                _=tokio::signal::ctrl_c()=>{
                    if exec {
                        eprintln!("The command may still be running. Use commander task sandbox stop <task-id> to stop the container.");
                    }
                    if finish {
                        eprintln!("Waiting for sbx to finish so the sandbox stays locked.");
                        run.await?;
                    }
                    Ok(130)
                },
                result=&mut run=>result,
            };
        }
        Action::Migrate(path) => {
            let _guard = offline_guard(&home).await?;
            migrate(&path, json)
                .map_err(|e| ServerProtocolError::new("MIGRATION_FAILED", e.to_string()))?;
        }
        Action::Run(lifecycle, idle) => run_server(&home, lifecycle, idle).await?,
        Action::Start(_) | Action::Status => {
            let status = if let Action::Start(idle) = action {
                let mut client = connect_or_start(&home, Lifecycle::Daemon, idle).await?;
                Some(client.status().await?)
            } else {
                inspect_server(&home).await?
            };
            if json {
                println!(
                    "{}",
                    json!({"ok":true,"running":status.is_some(),"status":status})
                )
            } else if let Some(s) = status {
                println!(
                    "Commander server running · PID {} · {} · {}",
                    s.pid,
                    json!(s.lifecycle).as_str().unwrap(),
                    s.home_dir
                )
            } else {
                println!("Commander server stopped.")
            }
        }
        Action::Stop => {
            let stopped = stop_server(&home).await?;
            if json {
                println!("{}", json!({"ok":true,"stopped":stopped}))
            } else {
                println!("Commander server stopped.")
            }
        }
    }
    Ok(0)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let json = args
        .iter()
        .take_while(|s| *s != "--")
        .any(|s| s == "--json");
    let (send, recv) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = send.send(cli::parse(&args, stdin));
    });
    let parsed = tokio::select! {
        _=tokio::signal::ctrl_c()=>return ExitCode::from(130),
        input=recv=>input.expect("argument parser exited"),
    };
    let result = match parsed {
        Ok(input) => execute(input).await,
        Err(message) => Err(ServerProtocolError::new("INVALID_INPUT", message)),
    };
    match result {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            let message = commander_core::credentials::redact_provider_credentials(&error.message);
            eprintln!("{}: {message}", error.code);
            if json {
                println!(
                    "{}",
                    json!({"ok":false,"error":{"code":error.code,"message":message}})
                )
            }
            ExitCode::FAILURE
        }
    }
}
