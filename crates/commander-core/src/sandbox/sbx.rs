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
    id: String,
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
    async fn inspection(&self) -> Result<Inspection, String> {
        let json = self.checked(&["inspect", &self.name, "--json"]).await?;
        let info: Inspection =
            serde_json::from_str(&json).map_err(|_| "Invalid sbx inspect response.")?;
        if uuid::Uuid::parse_str(&info.id).is_err()
            || info.name != self.name
            || info.workspace != self.root
            || !info.state.bytes().all(|b| b.is_ascii_alphabetic())
        {
            return Err("Unexpected sandbox identity or state.".into());
        }
        Ok(info)
    }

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
        let info = self.inspection().await?;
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
        args.extend([config.agent.as_deref().unwrap_or("shell"), path]);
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

use crate::process_runtime::{
    resolve_provider_executable, AsyncSpawnOptions, ExecutableLookupOptions,
};
pub(crate) struct Guest {
    runtime: SbxRuntime,
    pub id: String,
    pub agent: Option<String>,
    exe: String,
}

impl Guest {
    pub fn open(
        root: &Path,
        project: &Path,
        name: &str,
        agent: Option<String>,
    ) -> Result<Self, String> {
        let mut runtime = SbxRuntime::new(root, name)?;
        runtime
            .options
            .excluded_directories
            .push(project.to_owned());
        let opts = &runtime.options;
        let exe = resolve_provider_executable(
            if cfg!(windows) { "sbx.exe" } else { "sbx" },
            &ExecutableLookupOptions {
                cwd: Some(opts.cwd.clone()),
                env: opts.env.clone(),
                excluded_directories: opts.excluded_directories.clone(),
                allow_relative_path_entries: Some(false),
                ..Default::default()
            },
        )
        .ok_or("Install sbx on PATH to use this task.")?;
        let info = crate::providers::block_on(runtime.inspection())?;
        if info.state != "running" {
            return Err("Restart the task sandbox before sending a turn.".into());
        }
        Ok(Self {
            runtime,
            id: info.id,
            agent,
            exe,
        })
    }
    pub fn name(&self) -> &str {
        &self.runtime.name
    }
    // Docker kits use proxy placeholders. A placeholder alone is not
    // authentication evidence, and login status may only check local files.
    pub async fn proxy_configured(&self, service: &str) -> bool {
        for scope in [vec!["--sandbox", self.name()], vec!["--global"]] {
            let mut args = vec!["secret", "ls", "--quiet", "--service", service];
            args.extend(scope);
            if self
                .runtime
                .checked(&args)
                .await
                .is_ok_and(|s| !s.trim().is_empty())
            {
                return true;
            }
        }
        false
    }
    pub async fn probe(&self, cli: &str, args: &[&str], limit: usize) -> AsyncCommandResult {
        let mut opts = self.runtime.options.clone();
        opts.timeout = Duration::from_secs(20);
        opts.max_stdout_bytes = limit;
        opts.fail_on_overflow = true;
        let argv = ["--no-input", "exec", "--no-progress", self.name(), cli]
            .into_iter()
            .chain(args.iter().copied())
            .map(String::from)
            .collect::<Vec<_>>();
        run_async_command(&self.exe, &argv, &opts, None).await
    }
    async fn running(&self) -> Result<(), String> {
        let info = self.runtime.inspection().await?;
        if info.id != self.id || info.state != "running" {
            return Err("Sandbox changed before dispatch.".into());
        }
        Ok(())
    }
    /// `sbx exec` starts in the primary workspace, under the guest's name for it.
    pub async fn workdir(&self) -> Result<String, String> {
        // `exec` starts a stopped sandbox, so check before it.
        self.running().await?;
        let out = self.probe("pwd", &[], 4096).await;
        let path = out.stdout.trim();
        if out.error.is_some() || out.status != Some(0) || !path.starts_with('/') {
            return Err("Cannot read the sandbox working directory.".into());
        }
        Ok(path.into())
    }
    pub async fn launch(
        &self,
        cli: &str,
        args: Vec<String>,
    ) -> Result<(String, Vec<String>, AsyncSpawnOptions), String> {
        self.running().await?;
        let mut argv = vec!["--no-input", "exec", "-i", "--no-progress"];
        if cli == "claude" {
            argv.extend(["-e", "CLAUDE_CODE_FORWARD_SUBAGENT_TEXT=1"])
        }
        argv.extend([self.name(), cli]);
        let opts = &self.runtime.options;
        Ok((
            self.exe.clone(),
            argv.into_iter().map(String::from).chain(args).collect(),
            AsyncSpawnOptions {
                cwd: Some(opts.cwd.clone()),
                env: opts.env.clone(),
                pipe_stdin: true,
                ..Default::default()
            },
        ))
    }
    // Killing the local transport does not establish that the guest process exited.
    pub async fn stop(&self) -> Result<(), String> {
        let info = self.runtime.inspection().await?;
        if info.id != self.id {
            return Err("Sandbox changed.".into());
        }
        if info.state != "stopped" {
            self.runtime.checked(&["stop", self.name()]).await?;
        }
        let info = self.runtime.inspection().await?;
        if info.id != self.id || info.state != "stopped" {
            return Err("Sandbox stop unconfirmed.".into());
        }
        Ok(())
    }
}
