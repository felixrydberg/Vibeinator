use super::{Action, Config, Report};
use crate::{
    credentials::sanitize_historical_text,
    process_runtime::{current_env_map, run_async_command, AsyncCommandResult, RunAsyncOptions},
};
use serde::Deserialize;
use std::{path::Path, time::Duration};

struct Sbx(RunAsyncOptions);

#[derive(Deserialize)]
struct Inspection {
    name: String,
    workspace: std::path::PathBuf,
    state: String,
}

#[derive(Deserialize)]
struct Port {
    host_port: Option<u16>,
    sandbox_port: u16,
    host_ip: Option<std::net::IpAddr>,
}

impl Sbx {
    async fn call(&self, args: &[&str]) -> Result<AsyncCommandResult, String> {
        let argv = std::iter::once("--no-input")
            .chain(args.iter().copied())
            .map(String::from)
            .collect::<Vec<_>>();
        let exe = if cfg!(windows) { "sbx.exe" } else { "sbx" };
        let result = run_async_command(exe, &argv, &self.0, None).await;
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

    async fn state(&self, name: &str, root: &Path) -> Result<String, String> {
        let json = self.checked(&["inspect", name, "--json"]).await?;
        let info: Inspection =
            serde_json::from_str(&json).map_err(|_| "Invalid sbx inspect response.")?;
        if info.name != name
            || info.workspace != root
            || !info.state.bytes().all(|b| b.is_ascii_alphabetic())
        {
            return Err("Unexpected sandbox identity or state.".into());
        }
        Ok(info.state.to_ascii_lowercase())
    }

    async fn ports(&self, name: &str) -> Result<Vec<String>, String> {
        let json = self.checked(&["port", "ls", name, "--json"]).await?;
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

    async fn launch(&self, root: &Path, name: &str, config: &Config) -> Result<(), String> {
        let path = root.to_str().ok_or("Invalid worktree path.")?;
        if root.components().any(|c| matches!(c,std::path::Component::Normal(part) if part.to_string_lossy().contains(':'))) {
            return Err("The worktree path contains a sandbox mount separator.".into());
        }
        let ports = config.ports.iter().map(u16::to_string).collect::<Vec<_>>();
        let mut args = vec!["run", "--detach", "--name", name, "--skills", "off"];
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
}

fn client(root: &Path) -> Result<(Sbx, tempfile::TempDir), String> {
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
    let sbx = Sbx(RunAsyncOptions {
        cwd: cwd.path().into(),
        env: Some(env),
        timeout: Duration::from_secs(600),
        max_stdout_bytes: 65536,
        max_stderr_bytes: 65536,
        fail_on_overflow: false,
        own_process_group: true,
        excluded_directories: vec![root.into()],
        stdin_bytes: None,
    });
    Ok((sbx, cwd))
}

pub(super) async fn preflight(root: &Path) -> Result<(), String> {
    let (sbx, _cwd) = client(root)?;
    sbx.checked(&["ls", "--quiet"]).await.map(|_| ())
}

pub(super) async fn run(
    root: &Path,
    name: &str,
    action: &Action,
    config: &Config,
) -> Result<Report, String> {
    let (mut sbx, _cwd) = client(root)?;
    let exists = sbx
        .checked(&["ls", "--quiet"])
        .await?
        .lines()
        .any(|s| s.trim() == name);
    let mut report = Report {
        name: name.into(),
        state: "missing".into(),
        ports: vec![],
        exit_code: None,
        stdout: String::new(),
        stderr: String::new(),
        truncated: false,
    };
    if exists {
        report.state = sbx.state(name, root).await?;
    } else if matches!(action, Action::Remove | Action::Status) {
        return Ok(report);
    } else if !matches!(action, Action::Create | Action::Rebuild) {
        return Err("Sandbox is missing. Rebuild it first.".into());
    }
    match action {
        Action::Remove => {
            sbx.checked(&["rm", "--force", name]).await?;
            report.state = "missing".into();
            return Ok(report);
        }
        Action::Create if exists => {
            if report.state != "running" {
                return Err(
                    "Sandbox exists but is not running. Use task sandbox restart or rebuild."
                        .into(),
                );
            }
        }
        Action::Create | Action::Rebuild => {
            if exists {
                sbx.checked(&["rm", "--force", name]).await?;
            }
            sbx.launch(root, name, config).await?;
            report.state = sbx.state(name, root).await?;
        }
        Action::Status => {}
        Action::Stop | Action::Restart => {
            if report.state != "stopped" {
                sbx.checked(&["stop", name]).await?;
            }
            if matches!(action, Action::Restart) {
                sbx.checked(&["run", "--detach", "--name", name]).await?;
            }
            report.state = sbx.state(name, root).await?;
        }
        Action::Exec { argv, detach } => {
            if report.state != "running" {
                return Err("Restart the sandbox before running commands.".into());
            }
            let mut args = vec!["exec", name];
            if *detach {
                // sbx exec has no detach flag. Keep untrusted arguments out of shell syntax.
                const SERVICE: &str = r#"command -v nohup >/dev/null && command -v "$1" >/dev/null || exit 127
nohup "$@" </dev/null >/dev/null 2>&1 &"#;
                args.extend(["sh", "-c", SERVICE, "service"]);
            }
            args.extend(argv.iter().map(String::as_str));
            sbx.0.timeout = Duration::from_secs(1800);
            let result = sbx.call(&args).await?;
            report.exit_code = result.status;
            report.truncated = result.stdout_truncated || result.stderr_truncated;
            report.stdout =
                sanitize_historical_text(&result.stdout).map_err(|_| "Cannot sanitize stdout")?;
            report.stderr =
                sanitize_historical_text(&result.stderr).map_err(|_| "Cannot sanitize stderr")?;
        }
    }
    if matches!(action, Action::Create | Action::Rebuild | Action::Restart)
        && report.state != "running"
    {
        return Err("Sandbox did not start. Check task sandbox status before retrying.".into());
    }
    if !matches!(action, Action::Exec { .. })
        && !config.ports.is_empty()
        && report.state == "running"
    {
        report.ports = sbx.ports(name).await?;
    }
    Ok(report)
}
