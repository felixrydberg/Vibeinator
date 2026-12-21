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
    client: &mut Client,
    command: &mut CommanderCommand,
) -> Result<(), ServerProtocolError> {
    let CommanderCommand::TurnsStart {
        provider,
        model: model @ None,
        reasoning_effort: effort @ None,
        ..
    } = command
    else {
        return Ok(());
    };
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
                result=use_last_route(&mut client, &mut command)=>result?,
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
