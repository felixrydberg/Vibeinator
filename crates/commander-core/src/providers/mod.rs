mod frames;
mod requests;
mod subagents;
pub mod usage;

use crate::credentials::redact_provider_credentials as redact;
use crate::process_runtime::*;
use crate::sandbox::Guest;
use commander_protocol::provider::*;
use regex::Regex;
pub use requests::{ApprovalRequest, Approvals};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    LazyLock,
};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::time::timeout;
use ProviderId::*;
fn guest_cli(provider: ProviderId) -> &'static str {
    match provider {
        Codex => "codex",
        Claude => "claude",
        Antigravity => "agy",
    }
}
impl ProviderApi for Guest {
    fn get_provider_usage(&self, provider: ProviderId, _: Option<&str>) -> ProviderUsage {
        ProviderUsage {
            provider,
            supported: false,
            observed_at: chrono::Utc::now().to_rfc3339(),
            windows: vec![],
            message: Some("Guest quota unavailable.".into()),
        }
    }
    fn probe_provider(&self, provider: ProviderId, _: Option<&str>) -> ProviderProbe {
        probe_in(provider, None, Some(self))
    }
    fn run_provider(
        &self,
        input: RunProviderInput,
        cancel: &AtomicBool,
        emit: &mut Emit<'_>,
        approvals: &mut dyn Approvals,
    ) -> Result<ProviderRunResult, String> {
        run_in(input, cancel, emit, approvals, Some(self))
    }
}

pub struct RunProviderInput {
    pub provider: ProviderId,
    pub executable: Option<String>,
    pub cwd: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<ProviderReasoningEffort>,
    pub session_id: Option<String>,
    pub permission_profile: ProviderPermissionProfile,
    pub workflow_read_only: bool,
    /// The user can answer this turn's permission requests.
    pub interactive: bool,
    pub prompt: String,
    pub full_access: bool,
}

type Emit<'a> = dyn FnMut(ProviderEvent) -> Result<(), String> + 'a;

pub trait ProviderApi: Send + Sync {
    fn probe_provider(&self, provider: ProviderId, executable: Option<&str>) -> ProviderProbe {
        probe_provider(provider, executable)
    }
    fn get_provider_usage(&self, provider: ProviderId, executable: Option<&str>) -> ProviderUsage {
        get_provider_usage(provider, executable)
    }
    fn run_provider(
        &self,
        input: RunProviderInput,
        cancel: &AtomicBool,
        on_event: &mut Emit<'_>,
        approvals: &mut dyn Approvals,
    ) -> Result<ProviderRunResult, String> {
        run_provider(input, cancel, on_event, approvals)
    }
}
pub struct NativeProviders;
impl ProviderApi for NativeProviders {}

pub(crate) fn block_on<F: Future>(f: F) -> F::Output {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => h.block_on(f),
        Err(_) => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("provider runtime")
            .block_on(f),
    }
}

fn executable_for(
    provider: ProviderId,
    executable: Option<&str>,
    cwd: &Path,
) -> (String, Option<String>) {
    let name = executable
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if provider == Antigravity {
            "agy"
        } else {
            provider.as_str()
        });
    if name.len() > 4096
        || name.contains(['\0', '\r', '\n'])
        || redact(name) != name
        || (cfg!(windows)
            && name.as_bytes().get(1) == Some(&b':')
            && !Path::new(name).is_absolute())
    {
        return (String::new(), None);
    }
    let command = if has_path_separator(name) {
        std::path::absolute(name)
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    } else {
        name.to_string()
    };
    let resolved = resolve_provider_executable(
        &command,
        &ExecutableLookupOptions {
            cwd: Some(cwd.to_owned()),
            ..Default::default()
        },
    );
    (command, resolved)
}

pub fn validate_provider_model(provider: ProviderId, model: &str, models: &[String]) -> bool {
    is_provider_model_id(model)
        && redact(model) == model
        && (provider == Codex || models.is_empty() || models.iter().any(|m| m == model))
}

async fn command(
    guest: Option<&Guest>,
    cli: &str,
    args: &[&str],
    cwd: &Path,
    limit: usize,
) -> AsyncCommandResult {
    if let Some(vm) = guest {
        return vm.probe(cli, args, limit).await;
    }
    run_async_command(
        cli,
        &args.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        &RunAsyncOptions {
            cwd: cwd.to_owned(),
            env: None,
            timeout: Duration::from_secs(8),
            max_stdout_bytes: limit,
            max_stderr_bytes: 65536,
            fail_on_overflow: true,
            own_process_group: true,
            excluded_directories: vec![],
            stdin_bytes: None,
        },
        None,
    )
    .await
}

fn version(output: &AsyncCommandResult) -> Option<String> {
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?:^|\s)v?([0-9]+\.[0-9]+\.[0-9]+)\b").unwrap());
    Some(VERSION.captures(&format!("{}\n{}", output.stdout, output.stderr))?[1].to_owned())
}
fn supports_usage(provider: ProviderId, v: Option<&str>) -> bool {
    let min = match provider {
        Codex => return true,
        Claude => [2, 1, 273],
        Antigravity => [1, 5, 22],
    };
    v.and_then(|s| {
        s.split('.')
            .map(str::parse::<u32>)
            .collect::<Result<Vec<_>, _>>()
            .ok()
    })
    .is_some_and(|parts| parts.as_slice() >= min.as_slice())
}

async fn authentication(
    guest: Option<&Guest>,
    provider: ProviderId,
    cli: &str,
    cwd: &Path,
) -> ProviderAuthenticationStatus {
    use ProviderAuthenticationStatus::*;
    if let Some(vm) = guest.filter(|vm| vm.agent.as_deref() == Some(cli)) {
        let service = match provider {
            Codex => "openai",
            Claude => "anthropic",
            Antigravity => return Unknown,
        };
        return if vm.proxy_configured(service).await {
            Authenticated
        } else {
            Unauthenticated
        };
    }
    let args: &[&str] = match provider {
        Codex => &["login", "status"],
        Claude => &["auth", "status", "--json"],
        Antigravity => &["login", "--status"],
    };
    let out = command(guest, cli, args, cwd, 65536).await;
    if out.error.is_some() {
        return Unknown;
    }
    if provider == Claude {
        let Ok(value) = serde_json::from_str::<Value>(&out.stdout) else {
            return Unknown;
        };
        if value["loggedIn"] == true || value["logged_in"] == true {
            return Authenticated;
        }
        if value["loggedIn"] == false
            || value["logged_in"] == false
            || value["authMethod"] == "none"
        {
            return Unauthenticated;
        }
        return Unknown;
    }
    let stderr = out.stderr.to_lowercase();
    if out.status == Some(0) {
        Authenticated
    } else if out.status == Some(1)
        || (provider == Codex
            && ["not logged in", "unauthenticated", "login required"]
                .iter()
                .any(|p| stderr.contains(p)))
    {
        Unauthenticated
    } else {
        Unknown
    }
}

async fn discover_models(
    guest: Option<&Guest>,
    provider: ProviderId,
    cli: &str,
    cwd: &Path,
) -> Vec<String> {
    let out = match provider {
        Claude => return vec![],
        Codex => {
            command(
                guest,
                cli,
                &["debug", "models", "--bundled"],
                cwd,
                2 * 1048576,
            )
            .await
        }
        Antigravity => command(guest, cli, &["models"], cwd, 65536).await,
    };
    let mut models = vec![];
    if out.status != Some(0) || out.error.is_some() {
        return models;
    }
    let mut add = |name: &str| {
        if validate_provider_model(provider, name, &[]) && !models.iter().any(|m| m == name) {
            models.push(name.to_owned())
        }
    };
    if provider == Codex {
        let v: Value = serde_json::from_str(&out.stdout).unwrap_or_default();
        for row in array(&v["models"]) {
            if row["visibility"] == "list" {
                add(string(&row["slug"]))
            }
        }
    } else {
        let ansi = Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").unwrap();
        for line in ansi.replace_all(&out.stdout, "").lines() {
            if let Some(name) = line
                .trim()
                .trim_start_matches(['*', '•', '>', '-'])
                .split_whitespace()
                .next()
            {
                if !matches!(
                    name.to_lowercase().as_str(),
                    "model" | "models" | "name" | "available" | "default"
                ) {
                    add(name)
                }
            }
        }
    }
    models
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn model_label(id: &str) -> String {
    static CLAUDE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^claude-([a-z0-9]+)-(\d+)-(\d+)$").unwrap());
    static GPT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^gpt-(\d+)(?:-(\d+))?(?:-(.*))?$").unwrap());
    fn title(s: &str) -> String {
        s.split_whitespace()
            .map(|word| {
                if word.eq_ignore_ascii_case("gpt") {
                    "GPT".into()
                } else {
                    word[..1].to_uppercase() + &word[1..]
                }
            })
            .collect::<Vec<_>>()
            .join(" ")
    }
    if let Some(m) = CLAUDE.captures(id) {
        return format!("Claude {} {}.{}", title(&m[1]), &m[2], &m[3]);
    }
    if let Some(m) = GPT.captures(id) {
        let mut label = format!("GPT-{}", &m[1]);
        if let Some(minor) = m.get(2) {
            label.push('.');
            label.push_str(minor.as_str())
        }
        if let Some(rest) = m.get(3) {
            label.push(' ');
            label.push_str(&title(rest.as_str()))
        }
        return label;
    }
    title(&id.replace(['-', '_', '/'], " "))
}

fn effort_model(name: &str) -> (&str, Option<ProviderReasoningEffort>) {
    static CATALOG: LazyLock<Value> =
        LazyLock::new(|| serde_json::from_str(include_str!("model_catalog.json")).unwrap());
    for effort in PROVIDER_REASONING_EFFORTS {
        let suffix = CATALOG["providers"]["antigravity"]["effortSuffixes"][effort.as_str()]
            .as_str()
            .unwrap();
        if let Some(id) = name.strip_suffix(suffix) {
            return (id, Some(*effort));
        }
    }
    (name, None)
}

fn aliases(
    provider: ProviderId,
    models: &[String],
) -> (Vec<ProviderModelAlias>, Vec<ProviderReasoningEffort>) {
    let mut aliases: Vec<ProviderModelAlias> = vec![];
    let mut efforts = match provider {
        Claude => PROVIDER_REASONING_EFFORTS.to_vec(),
        Codex => PROVIDER_REASONING_EFFORTS
            .iter()
            .copied()
            .filter(|e| *e != ProviderReasoningEffort::Max)
            .collect(),
        Antigravity => vec![],
    };
    let names = if provider == Claude {
        vec!["opus", "sonnet", "fable", "haiku"]
    } else {
        models.iter().map(String::as_str).collect()
    };
    for model in names {
        let (id, effort) = if provider == Antigravity {
            effort_model(model)
        } else {
            (model, None)
        };
        if !aliases.iter().any(|a| a.id == id) {
            aliases.push(ProviderModelAlias {
                id: id.into(),
                label: model_label(id),
                effort_models: (provider == Antigravity).then(BTreeMap::new),
                default_effort: effort,
            })
        }
        let alias = aliases.iter_mut().find(|a| a.id == id).unwrap();
        if let Some(e) = effort {
            if !efforts.contains(&e) {
                efforts.push(e)
            }
            alias
                .effort_models
                .as_mut()
                .unwrap()
                .insert(e, model.into());
        } else {
            alias.default_effort = None
        }
    }
    (aliases, efforts)
}

pub fn probe_provider(provider: ProviderId, executable: Option<&str>) -> ProviderProbe {
    probe_in(provider, executable, None)
}
fn probe_in(
    provider: ProviderId,
    executable: Option<&str>,
    guest: Option<&Guest>,
) -> ProviderProbe {
    let cwd = std::env::current_dir().unwrap_or_default();
    let (name, cli) = if guest.is_some() {
        let name = guest_cli(provider).to_string();
        (name.clone(), Some(name))
    } else {
        executable_for(provider, executable, &cwd)
    };
    let mut probe = ProviderProbe {
        provider,
        executable: Some(cli.clone().unwrap_or(name)),
        installed: false,
        version: None,
        authentication: ProviderAuthenticationStatus::Unknown,
        models: vec![],
        capabilities: ProviderCapabilities {
            start: true,
            resume: true,
            stop: true,
            full_access: false,
            usage: false,
            model_aliases: None,
            reasoning_efforts: None,
        },
        pstack: guest
            .is_none()
            .then(|| crate::pstack::detect_pstack_for_provider(provider, None)),
    };
    if let Some(cli) = cli {
        block_on(async {
            let out = command(guest, &cli, &["--version"], &cwd, 65536).await;
            probe.version = version(&out);
            probe.installed = out.error.is_none() && out.status == Some(0);
            if probe.installed {
                (probe.authentication, probe.models) = tokio::join!(
                    authentication(guest, provider, &cli, &cwd),
                    discover_models(guest, provider, &cli, &cwd)
                );
                probe.capabilities.usage =
                    guest.is_none() && supports_usage(provider, probe.version.as_deref());
            }
        })
    }
    let (models, efforts) = aliases(provider, &probe.models);
    probe.capabilities.model_aliases = (!models.is_empty()).then_some(models);
    probe.capabilities.reasoning_efforts = Some(efforts);
    probe
}

pub use usage::get_provider_usage;

fn write_access(input: &RunProviderInput) -> bool {
    !input.workflow_read_only && input.permission_profile != ProviderPermissionProfile::ReadOnly
}

/// The provider reviews actions itself and passes on only what it wants the user to decide.
fn auto(input: &RunProviderInput) -> bool {
    write_access(input) && input.permission_profile == ProviderPermissionProfile::Auto
}

fn invocation(input: &RunProviderInput) -> Vec<String> {
    let base = match input.provider {
        Codex => vec!["app-server", "--listen", "stdio://"],
        Antigravity => vec!["acp"],
        Claude => vec![
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-mode",
            if auto(input) {
                "auto"
            } else if write_access(input) {
                "acceptEdits"
            } else {
                "plan"
            },
        ],
    };
    let mut args = base.into_iter().map(str::to_owned).collect::<Vec<_>>();
    // Codex and Antigravity take the model, effort, and session over their protocol.
    if input.provider != Claude {
        return args;
    }
    if input.interactive {
        args.extend(["--permission-prompt-tool".into(), "stdio".into()])
    }
    if let Some(model) = &input.model {
        args.extend(["--model".into(), model.clone()])
    }
    if let Some(effort) = input.reasoning_effort {
        args.extend(["--effort".into(), effort.to_string()])
    }
    if let Some(session) = &input.session_id {
        args.extend(["--resume".into(), session.clone()])
    }
    args
}

use ProviderRunEvidence::*;
use ProviderRunOutcome::*;

fn result(
    provider: ProviderId,
    outcome: ProviderRunOutcome,
    evidence: ProviderRunEvidence,
    message: &str,
) -> ProviderRunResult {
    ProviderRunResult {
        provider,
        outcome,
        evidence,
        message: (!message.is_empty()).then(|| message.into()),
        session_id: None,
        exit_code: None,
        quota_exhausted: None,
    }
}

pub fn run_provider(
    input: RunProviderInput,
    cancel: &AtomicBool,
    emit: &mut Emit<'_>,
    approvals: &mut dyn Approvals,
) -> Result<ProviderRunResult, String> {
    run_in(input, cancel, emit, approvals, None)
}
fn run_in(
    mut input: RunProviderInput,
    cancel: &AtomicBool,
    emit: &mut Emit<'_>,
    approvals: &mut dyn Approvals,
    guest: Option<&Guest>,
) -> Result<ProviderRunResult, String> {
    let provider = input.provider;
    if input.prompt.is_empty() || input.prompt.encode_utf16().count() > 200000 {
        return Err(
            "Provider prompt must be non-empty and within the supported size limit.".into(),
        );
    }
    if input.full_access {
        return Err("Full access is not exposed by Commander provider adapters.".into());
    }
    if input
        .model
        .as_ref()
        .is_some_and(|m| !validate_provider_model(provider, m, &[]))
    {
        return Err("Unsupported provider model.".into());
    }
    if let Some(e) = input.reasoning_effort {
        if (provider == Codex && e == ProviderReasoningEffort::Max)
            || (provider == Antigravity
                && input.model.as_deref().and_then(|m| effort_model(m).1) != Some(e))
        {
            return Err("Unsupported provider reasoning effort.".into());
        }
    }
    if input
        .session_id
        .as_ref()
        .is_some_and(|s| !subagents::identifier(s))
    {
        return Err("Invalid provider session reference.".into());
    }
    let cwd = Path::new(&input.cwd);
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Ok(result(
            provider,
            Failed,
            SpawnError,
            "Provider working directory is unavailable.",
        ));
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(result(
            provider,
            Cancelled,
            Signal,
            "Provider run cancelled before start.",
        ));
    }
    if emit(ProviderEvent::Status {
        status: TurnStatus::Starting,
        message: None,
    })
    .is_err()
    {
        return Ok(result(
            provider,
            Uncertain,
            MissingTerminalRecord,
            "Turn state could not be recorded.",
        ));
    }
    // The protocol takes the working directory, which the guest may name differently.
    let r = match guest.map(|vm| block_on(vm.workdir())).transpose() {
        Ok(cwd) => {
            if let Some(cwd) = cwd {
                input.cwd = cwd;
            }
            block_on(execute(&input, cancel, emit, approvals, guest))
        }
        Err(message) => result(provider, Failed, SpawnError, &message),
    };
    let status = match r.outcome {
        Failed => TurnStatus::Failed,
        Uncertain => TurnStatus::Uncertain,
        Completed => TurnStatus::Completed,
        Cancelled => TurnStatus::Cancelled,
    };
    if emit(ProviderEvent::Status {
        status,
        message: Some(
            r.message
                .clone()
                .unwrap_or_else(|| "Provider turn completed.".into()),
        ),
    })
    .is_err()
        && r.evidence != SpawnError
    {
        return Ok(result(
            provider,
            Uncertain,
            MissingTerminalRecord,
            "Terminal turn state could not be committed.",
        ));
    }
    Ok(r)
}

#[derive(Debug)]
enum Failure {
    Input,
    Output,
    Cancel,
    Approval(String),
}

/// Reads provider frames and answers its requests until stdout closes.
/// Waiting for an answer never stops reading, so parallel work keeps streaming.
async fn converse(
    stdout: tokio::process::ChildStdout,
    send: mpsc::UnboundedSender<String>,
    input: &RunProviderInput,
    stream: &mut frames::Stream,
    emit: &mut Emit<'_>,
    approvals: &mut dyn Approvals,
) -> Result<(), Failure> {
    // Codex sends whole command outputs and diffs in one frame.
    const FRAME: usize = 16 * 1048576;
    const TOTAL: usize = 256 * 1048576;
    let provider = input.provider;
    let mut send = Some(send);
    let mut waiting: Vec<(String, Value)> = vec![];
    let mut reader = BufReader::new(stdout);
    let mut line = vec![];
    let mut total = 0;
    // Kept across reads, so steady output cannot postpone an answer.
    let mut poll = tokio::time::interval(Duration::from_millis(50));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    stream.open(input);
    loop {
        if let Some(pipe) = &send {
            for value in stream.out.drain(..) {
                pipe.send(format!("{value}\n"))
                    .map_err(|_| Failure::Input)?
            }
        }
        // A closed stdin tells the provider that the turn is over.
        if stream.terminal.is_some() {
            send = None;
            waiting.clear();
        }
        let mut bounded = (&mut reader).take((FRAME + 1 - line.len()) as u64);
        tokio::select! {
            read = bounded.read_until(b'\n', &mut line) => {
                read.map_err(|_| Failure::Output)?;
            }
            _ = poll.tick(), if !waiting.is_empty() => {
                let mut open = vec![];
                for (id, frame) in waiting {
                    match approvals.answer(&id).map_err(Failure::Approval)? {
                        Some(allow) => {
                            stream.declined |= !allow;
                            stream.out.push(requests::reply(provider, &frame, allow))
                        }
                        None => open.push((id, frame)),
                    }
                }
                waiting = open;
                continue;
            }
        }
        if line.is_empty() {
            return Ok(());
        }
        total += line.len();
        if total > TOTAL || line.len() > FRAME {
            return Err(Failure::Output);
        }
        if !line.trim_ascii().is_empty() {
            let v: Value = serde_json::from_slice(&line).map_err(|_| Failure::Output)?;
            if requests::is_request(provider, &v) {
                match requests::parse(input, &v, &stream.files) {
                    Some(requests::Incoming::Ask(ask)) => {
                        let (id, decision) = approvals.request(ask).map_err(Failure::Approval)?;
                        match decision {
                            Some(allow) => {
                                stream.declined |= !allow;
                                stream.out.push(requests::reply(provider, &v, allow))
                            }
                            None => waiting.push((id, v)),
                        }
                    }
                    Some(requests::Incoming::Refuse) => {
                        stream.declined = true;
                        stream.out.push(requests::reply(provider, &v, false))
                    }
                    None => stream.out.push(requests::unsupported(provider, &v)),
                }
            } else {
                stream.frame(input, &v, emit).map_err(|_| Failure::Output)?;
                for key in stream.withdrawn.drain(..) {
                    if let Some(i) = waiting
                        .iter()
                        .position(|(_, frame)| requests::key(provider, frame) == key)
                    {
                        let (id, _) = waiting.remove(i);
                        approvals.withdraw(&id).map_err(Failure::Approval)?
                    }
                }
            }
        }
        line.clear();
    }
}

async fn read_stderr(mut pipe: tokio::process::ChildStderr) -> Result<String, Failure> {
    let mut captured = vec![];
    let mut buf = [0; 8192];
    loop {
        let n = pipe.read(&mut buf).await.map_err(|_| Failure::Output)?;
        if n == 0 {
            break;
        }
        captured.extend_from_slice(&buf[..n.min(16384 - captured.len())])
    }
    Ok(String::from_utf8_lossy(&captured).into_owned())
}

async fn execute(
    input: &RunProviderInput,
    cancel: &AtomicBool,
    emit: &mut Emit<'_>,
    approvals: &mut dyn Approvals,
    guest: Option<&Guest>,
) -> ProviderRunResult {
    let p = input.provider;
    let spawn_error = || {
        result(
            p,
            Failed,
            SpawnError,
            "Provider executable was not available.",
        )
    };
    let args = invocation(input);
    let (cli, args, options) = if let Some(vm) = guest {
        let Ok(cmd) = vm.launch(guest_cli(p), args).await else {
            return spawn_error();
        };
        cmd
    } else {
        let (_, Some(cli)) = executable_for(p, input.executable.as_deref(), Path::new(&input.cwd))
        else {
            return spawn_error();
        };
        let env = (p == Claude).then(|| {
            let mut env = current_env_map();
            env.entry("CLAUDE_CODE_FORWARD_SUBAGENT_TEXT".into())
                .or_insert_with(|| "1".into());
            env
        });
        let options = AsyncSpawnOptions {
            cwd: Some(input.cwd.clone().into()),
            env,
            pipe_stdin: true,
            ..Default::default()
        };
        (cli, args, options)
    };
    if cancel.load(Ordering::Acquire) {
        return result(p, Cancelled, Signal, "Provider run cancelled before start.");
    }
    let Ok((mut child, _)) = spawn_async_command(&cli, &args, &options) else {
        return spawn_error();
    };
    // Held outside the exchange: a provider that sees stdin close exits by itself, and then
    // stopping its process tree could no longer be verified.
    let mut pipe = child.stdin.take();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let mut stream = frames::Stream::default();
    let (send, mut lines) = mpsc::unbounded_channel::<String>();
    let observed = tokio::select! {
        result=async{
            tokio::try_join!(
                async{
                    let stdin = pipe.as_mut().ok_or(Failure::Input)?;
                    while let Some(line) = lines.recv().await {
                        stdin.write_all(line.as_bytes()).await.map_err(|_|Failure::Input)?;
                        stdin.flush().await.map_err(|_|Failure::Input)?;
                    }
                    pipe = None;
                    Ok(())
                },
                converse(stdout,send,input,&mut stream,emit,approvals),
                read_stderr(stderr),
                async{child.wait().await.map_err(|_|Failure::Output)}
            )
        }=>result,
        _=async{while !cancel.load(Ordering::Acquire){tokio::time::sleep(Duration::from_millis(25)).await}}=>Err(Failure::Cancel)
    };
    let failed = || {
        result(
            p,
            Uncertain,
            MissingTerminalRecord,
            "Provider output could not be fully committed. Reconcile this turn before retrying.",
        )
    };
    let (exit, stderr, cancelled) = match observed {
        Ok((_, _, stderr, status)) => (status.code().map(i64::from), stderr, None),
        Err(e) => {
            let termination = terminate_owned_process_tree(&mut child, Default::default()).await;
            if let Some(vm) = guest {
                if vm.stop().await.is_err() {
                    return result(
                        p,
                        Uncertain,
                        Signal,
                        "Could not verify sandbox shutdown. Check the VM and reconcile this turn.",
                    );
                }
            }
            match e {
                Failure::Input => return result(p, Uncertain, ProcessExit, "The provider input stream closed before prompt delivery was confirmed. Reconcile this turn before retrying."),
                Failure::Output => return failed(),
                Failure::Approval(message) => return result(p, Uncertain, MissingTerminalRecord, &message),
                Failure::Cancel => (None, String::new(), Some(termination.tree_exited)),
            }
        }
    };
    if stream.finish(p, &stderr, emit).is_err() {
        return failed();
    }
    if cancelled.is_none() && (stream.rejected || !stream.prompted) {
        let mut r = result(p, Failed, SpawnError, "The provider stopped or refused the session, model, or prompt before the turn started.");
        r.exit_code = exit;
        return r;
    }
    if input.session_id.is_some() && stream.session.is_none() {
        return result(p, Uncertain, MissingTerminalRecord, "The provider did not confirm the requested session. Reconcile this turn before retrying.");
    }
    let mut r = match (&stream.approval, &stream.terminal, cancelled) {
        (Some(message), _, _) => result(p, Failed, ApprovalRequired, message),
        (_, Some((TurnResultStatus::Success, _)), _) if exit == Some(0) => result(p, Completed, ProviderResult, ""),
        (_, Some((TurnResultStatus::Error, _)), _) => result(p, Failed, ProviderResult, "Provider reported a failed turn."),
        (_, _, Some(true)) => result(p, Cancelled, Signal, "Provider cancellation was observed and its process tree exited."),
        (_, _, Some(false)) => return result(p, Uncertain, Signal, "Cancellation was requested, but process exit was not fully verified."),
        (_, terminal, _) if terminal.is_some() || exit.is_some_and(|code| code != 0) => result(p, Uncertain, ProcessExit, "Provider process exit conflicted with turn completion evidence. Reconcile this turn before retrying."),
        _ => result(p, Uncertain, MissingTerminalRecord, "Provider ended without a terminal result. Reconcile this turn before retrying."),
    };
    r.exit_code = exit;
    r.session_id = stream.session;
    if r.evidence == ProviderResult {
        let (status, usage) = stream.terminal.unwrap();
        if emit(ProviderEvent::Result { status, usage }).is_err() {
            return failed();
        }
        if stream.quota && r.outcome == Failed {
            r.quota_exhausted = Some(true)
        }
    }
    r
}
#[cfg(test)]
mod tests;
