use super::{
    runtime::{CommandOutput, SandboxRuntime, State},
    Config,
};
use crate::process_runtime::{
    current_env_map, run_async_command, AsyncCommandResult, RunAsyncOptions,
};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) struct SbxRuntime {
    options: RunAsyncOptions,
    _cwd: tempfile::TempDir,
    root: PathBuf,
    name: String,
}

#[derive(Deserialize)]
struct Inspection {
    name: String,
    workspace: PathBuf,
    state: String,
}

#[derive(Deserialize)]
struct Port {
    host_port: Option<u16>,
    sandbox_port: u16,
    host_ip: Option<std::net::IpAddr>,
}

impl SbxRuntime {
    async fn call(&self, args: &[&str]) -> Result<AsyncCommandResult, String> {
        let argv = std::iter::once("--no-input")
            .chain(args.iter().copied())
            .map(String::from)
            .collect::<Vec<_>>();
        let exe = if cfg!(windows) { "sbx.exe" } else { "sbx" };
        let result = run_async_command(exe, &argv, &self.options, None).await;
        if result.error.is_some() || result.status.is_none() {
            return Err("Cannot run sbx or the client timed out. Check sbx on PATH and sandbox status before retrying.".into());
        }
        Ok(result)
    }

    async fn checked(&self, args: &[&str]) -> Result<String, String> {
        let result = self.call(args).await?;
        if result.status != Some(0) || result.stdout_truncated {
            if result.stderr.contains("not signed in") {
                return Err("Sign in to Docker Sandboxes with sbx login.".into());
            }
            if result
                .stderr
                .contains("global network policy has not been initialized")
            {
                return Err("Choose a local network policy with sbx policy init before starting a sandbox. See sbx policy init --help.".into());
            }
            return Err(format!(
                "sbx {} failed. Check sbx diagnose and the sandbox template.",
                args[0]
            ));
        }
        Ok(result.stdout)
    }
}

impl SandboxRuntime for SbxRuntime {
    const ID: &'static str = "sbx";

    fn new(root: &Path, name: &str) -> Result<Self, String> {
        // No implicit current-directory mount or executable lookup in project content.
        let cwd = tempfile::tempdir().map_err(|e| e.to_string())?;
        let mut env = current_env_map();
        env.retain(|key, _| {
            matches!(
                key.to_ascii_uppercase().as_str(),
                "HOME"
                    | "USER"
                    | "USERPROFILE"
                    | "LOCALAPPDATA"
                    | "APPDATA"
                    | "PROGRAMDATA"
                    | "PATH"
                    | "PATHEXT"
                    | "SYSTEMROOT"
                    | "WINDIR"
                    | "TEMP"
                    | "TMP"
                    | "TMPDIR"
                    | "XDG_RUNTIME_DIR"
                    | "XDG_CONFIG_HOME"
                    | "XDG_DATA_HOME"
                    | "DBUS_SESSION_BUS_ADDRESS"
                    | "LANG"
                    | "LC_ALL"
                    | "SHELL"
                    | "LOGNAME"
                    | "COMSPEC"
                    | "PROGRAMFILES"
            )
        });
        let options = RunAsyncOptions {
            cwd: cwd.path().into(),
            env: Some(env),
            timeout: Duration::from_secs(600),
            max_stdout_bytes: 65536,
            max_stderr_bytes: 65536,
            fail_on_overflow: false,
            own_process_group: true,
            excluded_directories: vec![root.into()],
            stdin_bytes: None,
        };
        Ok(Self {
            options,
            _cwd: cwd,
            root: root.to_owned(),
            name: name.into(),
        })
    }

    async fn inspect(&self) -> Result<State, String> {
        let name = &self.name;
        if !self
            .checked(&["ls", "--quiet"])
            .await?
            .lines()
            .any(|s| s.trim() == name)
        {
            return Ok(State::Missing);
        }
        let json = self.checked(&["inspect", name, "--json"]).await?;
        let info: Inspection =
            serde_json::from_str(&json).map_err(|_| "Invalid sbx inspect response.")?;
        if info.name != self.name
            || info.workspace != self.root
            || !info.state.bytes().all(|b| b.is_ascii_alphabetic())
        {
            return Err("Unexpected sandbox identity or state.".into());
        }
        Ok(match info.state.to_ascii_lowercase().as_str() {
            "running" => State::Running,
            "stopped" => State::Stopped,
            "missing" | "" => return Err("Invalid sbx state.".into()),
            other => State::Other(other.into()),
        })
    }

    async fn ports(&self) -> Result<Vec<String>, String> {
        let json = self.checked(&["port", "ls", &self.name, "--json"]).await?;
        let rows: Vec<Port> =
            serde_json::from_str(&json).map_err(|_| "Invalid sbx port listing.")?;
        Ok(rows
            .into_iter()
            .filter_map(|row| {
                Some(format!(
                    "{}:{}->{}",
                    row.host_ip?, row.host_port?, row.sandbox_port
                ))
            })
            .collect())
    }

    async fn launch(&mut self, config: &Config) -> Result<(), String> {
        let root = &self.root;
        let path = root.to_str().ok_or("Invalid worktree path.")?;
        if root.components().any(|c| matches!(c,std::path::Component::Normal(part) if part.to_string_lossy().contains(':'))) {
            return Err("The worktree path contains a sandbox mount separator.".into());
        }
        let ports = config.ports.iter().map(u16::to_string).collect::<Vec<_>>();
        let mut args = vec!["run", "--detach", "--name", &self.name, "--skills", "off"];
        if let Some(template) = &config.template {
            args.extend(["--template", template]);
        }
        for port in &ports {
            args.extend(["--publish", port]);
        }
        args.extend(["shell", path]);
        self.checked(&args).await?;
        Ok(())
    }

    async fn start(&mut self) -> Result<(), String> {
        self.checked(&["run", "--detach", "--name", &self.name])
            .await
            .map(|_| ())
    }

    async fn stop(&mut self) -> Result<(), String> {
        self.checked(&["stop", &self.name]).await.map(|_| ())
    }

    async fn remove(&mut self) -> Result<(), String> {
        self.checked(&["rm", "--force", &self.name])
            .await
            .map(|_| ())
    }

    async fn exec(&mut self, argv: &[String], detach: bool) -> Result<CommandOutput, String> {
        let mut args = vec!["exec", &self.name];
        if detach {
            // sbx exec has no detach flag. Keep untrusted arguments out of shell syntax.
            const SERVICE: &str = r#"command -v nohup >/dev/null && command -v "$1" >/dev/null || exit 127
nohup "$@" </dev/null >/dev/null 2>&1 &"#;
            args.extend(["sh", "-c", SERVICE, "service"]);
        }
        args.extend(argv.iter().map(String::as_str));
        self.options.timeout = Duration::from_secs(1800);
        let result = self.call(&args).await?;
        Ok(CommandOutput {
            exit_code: result.status.ok_or("Missing sbx command exit status.")?,
            truncated: result.stdout_truncated || result.stderr_truncated,
            stdout: result.stdout,
            stderr: result.stderr,
        })
    }
}
