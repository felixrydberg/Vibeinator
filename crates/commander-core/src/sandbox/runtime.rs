use super::{Action, Config, Report};
use crate::credentials::sanitize_historical_text;
use std::path::Path;

pub(super) struct CommandOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum State {
    Missing,
    Running,
    Stopped,
    Other(String),
}

impl State {
    fn label(self) -> String {
        match self {
            Self::Missing => "missing".into(),
            Self::Running => "running".into(),
            Self::Stopped => "stopped".into(),
            Self::Other(label) => label,
        }
    }
}

/// One operation on one named sandbox. Inspection must verify the workspace
/// and distinguish confirmed absence from an unavailable runtime.
pub(super) trait SandboxRuntime: Sized {
    const ID: &'static str;
    fn new(root: &Path, project: &Path, name: &str) -> Result<Self, String>;
    async fn inspect(&self) -> Result<State, String>;
    async fn launch(&mut self, config: &Config) -> Result<(), String>;
    async fn start(&mut self) -> Result<(), String>;
    async fn stop(&mut self) -> Result<(), String>;
    async fn remove(&mut self) -> Result<(), String>;
    async fn ports(&self) -> Result<Vec<String>, String>;
    async fn exec(&mut self, argv: &[String], detach: bool) -> Result<CommandOutput, String>;
}

pub(super) async fn apply(
    runtime: &mut impl SandboxRuntime,
    name: String,
    mut state: State,
    config: &Config,
    action: &Action,
) -> Result<Report, String> {
    let mut report = Report {
        name,
        state: String::new(),
        ports: vec![],
        exit_code: None,
        stdout: String::new(),
        stderr: String::new(),
        truncated: false,
    };
    match action {
        Action::Status => {}
        Action::Remove => {
            if state != State::Missing {
                runtime.remove().await?;
            }
            state = State::Missing;
        }
        Action::Create if state != State::Missing => {
            if state != State::Running {
                return Err(
                    "Sandbox exists but is not running. Use task sandbox restart or rebuild."
                        .into(),
                );
            }
        }
        Action::Create | Action::Rebuild => {
            if state != State::Missing {
                runtime.remove().await?;
            }
            runtime.launch(config).await?;
            state = runtime.inspect().await?;
        }
        _ if state == State::Missing => return Err("Sandbox is missing. Rebuild it first.".into()),
        Action::Stop | Action::Restart => {
            if state != State::Stopped {
                runtime.stop().await?;
            }
            if matches!(action, Action::Restart) {
                runtime.start().await?;
            }
            state = runtime.inspect().await?;
        }
        Action::Exec { argv, detach } => {
            if state != State::Running {
                return Err("Restart the sandbox before running commands.".into());
            }
            let result = runtime.exec(argv, *detach).await?;
            report.exit_code = Some(result.exit_code);
            report.truncated = result.truncated;
            report.stdout =
                sanitize_historical_text(&result.stdout).map_err(|_| "Cannot sanitize stdout")?;
            report.stderr =
                sanitize_historical_text(&result.stderr).map_err(|_| "Cannot sanitize stderr")?;
        }
    }
    if matches!(action, Action::Create | Action::Rebuild | Action::Restart)
        && state != State::Running
    {
        return Err("Sandbox did not start. Check task sandbox status before retrying.".into());
    }
    if !matches!(action, Action::Exec { .. }) && !config.ports.is_empty() && state == State::Running
    {
        report.ports = runtime.ports().await?;
    }
    report.state = state.label();
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MemoryRuntime(State);

    impl SandboxRuntime for MemoryRuntime {
        const ID: &'static str = "memory";

        fn new(_: &Path, _: &Path, _: &str) -> Result<Self, String> {
            Ok(Self(State::Missing))
        }

        async fn inspect(&self) -> Result<State, String> {
            Ok(self.0.clone())
        }

        async fn launch(&mut self, _: &Config) -> Result<(), String> {
            assert_eq!(self.0, State::Missing);
            self.0 = State::Running;
            Ok(())
        }

        async fn start(&mut self) -> Result<(), String> {
            assert_eq!(self.0, State::Stopped);
            self.0 = State::Running;
            Ok(())
        }

        async fn stop(&mut self) -> Result<(), String> {
            assert_eq!(self.0, State::Running);
            self.0 = State::Stopped;
            Ok(())
        }

        async fn remove(&mut self) -> Result<(), String> {
            assert_ne!(self.0, State::Missing);
            self.0 = State::Missing;
            Ok(())
        }

        async fn ports(&self) -> Result<Vec<String>, String> {
            Ok(vec!["127.0.0.1:5000->80".into()])
        }

        async fn exec(&mut self, _: &[String], _: bool) -> Result<CommandOutput, String> {
            assert_eq!(self.0, State::Running);
            Ok(CommandOutput {
                exit_code: 17,
                stdout: "output".into(),
                stderr: String::new(),
                truncated: false,
            })
        }
    }

    #[tokio::test]
    async fn lifecycle_and_command_results_are_independent_of_sbx() {
        let mut runtime =
            MemoryRuntime::new(Path::new("unused"), Path::new("unused"), "test").unwrap();
        let config = Config {
            ports: vec![80],
            ..Config::default()
        };
        let exec = || Action::Exec {
            argv: vec!["test".into()],
            detach: false,
        };
        for (action, expected) in [
            (Action::Create, "running"),
            (Action::Create, "running"),
            (Action::Stop, "stopped"),
            (Action::Stop, "stopped"),
            (Action::Restart, "running"),
            (Action::Rebuild, "running"),
            (Action::Remove, "missing"),
            (Action::Remove, "missing"),
        ] {
            let before = runtime.inspect().await.unwrap();
            let report = apply(&mut runtime, "test".into(), before, &config, &action)
                .await
                .unwrap();
            assert_eq!(report.state, expected);
            let state = runtime.inspect().await.unwrap();
            let result = apply(&mut runtime, "test".into(), state, &config, &exec()).await;
            if expected == "running" {
                assert_eq!(report.ports, ["127.0.0.1:5000->80"]);
                let command = result.unwrap();
                assert_eq!(command.exit_code, Some(17));
                assert_eq!(command.stdout, "output");
            } else {
                assert!(report.ports.is_empty());
                assert!(result.is_err());
            }
        }
    }
}
