use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::process::{Command as StdCommand, Stdio};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command as TokioCommand};
use tokio::sync::watch;

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DEFAULT_WINDOWS_PATH_EXTENSIONS: &[&str] = &[".COM", ".EXE", ".BAT", ".CMD"];
const DEFAULT_POSIX_PATH_ENTRIES: &[&str] = &["/usr/bin", "/bin"];
const WINDOWS_COMMAND_NOT_FOUND_EXIT_CODE: i32 = 9009;

pub type EnvMap = BTreeMap<String, String>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlatformKind {
    Windows,
    Posix,
}

impl PlatformKind {
    pub const fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Posix
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessPresence {
    Alive,
    Dead,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessExecutionBackend {
    Native,
    Wsl,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsWslUncPath {
    pub distribution: String,
    pub linux_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessLaunchPlan {
    pub command: String,
    pub args: Vec<String>,
    pub windows_hide: bool,
    pub windows_verbatim_arguments: bool,
    pub requested_command: String,
    pub resolved_command: String,
    pub execution_backend: ProcessExecutionBackend,
}

#[derive(Debug, Clone, Default)]
pub struct ExecutableLookupOptions {
    pub platform: Option<PlatformKind>,
    pub env: Option<EnvMap>,
    pub cwd: Option<PathBuf>,
    pub allow_extensionless_on_windows: bool,
    pub allow_relative_path_entries: Option<bool>,
    pub excluded_directories: Vec<PathBuf>,
}

#[derive(Debug, Clone, Default)]
pub struct ProcessLaunchInput {
    pub platform: Option<PlatformKind>,
    pub cwd: Option<PathBuf>,
    pub env: Option<EnvMap>,
    pub show_window: bool,
    pub require_executable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProcessLaunchError {
    #[error("Command not found: {0}")]
    ExecutableNotFound(String),
    #[error("Working directory not found: {0}")]
    WorkingDirectoryNotFound(String),
    #[error("{0}")]
    UnsafeBatchCommand(String),
    #[error("Failed to spawn process: {0}")]
    SpawnFailed(String),
}

#[derive(Debug, Clone)]
pub struct SyncCommandOutput {
    pub status: Option<i32>,
    pub stdout: String,
    pub stdout_truncated: bool,
    pub stderr: String,
    pub stderr_truncated: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OwnedProcessTreeTermination {
    pub signal_sent: bool,
    pub tree_exited: bool,
    pub escalated: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct OwnedProcessTreeTerminationOptions {
    pub platform: Option<PlatformKind>,
    pub term_grace_ms: u64,
    pub kill_wait_ms: u64,
    pub poll_ms: u64,
}

impl Default for OwnedProcessTreeTerminationOptions {
    fn default() -> Self {
        Self {
            platform: None,
            term_grace_ms: 750,
            kill_wait_ms: 1_000,
            poll_ms: 25,
        }
    }
}

pub fn current_env_map() -> EnvMap {
    std::env::vars().collect()
}

pub fn inspect_process(pid: u32) -> ProcessPresence {
    if pid <= 1 || pid > 0x7fff_ffff {
        return ProcessPresence::Unknown;
    }
    inspect_process_platform(pid)
}

#[cfg(windows)]
fn inspect_process_platform(pid: u32) -> ProcessPresence {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            let err = GetLastError();
            return if err == ERROR_INVALID_PARAMETER {
                ProcessPresence::Dead
            } else {
                ProcessPresence::Unknown
            };
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        if ok == 0 {
            return ProcessPresence::Unknown;
        }
        if exit_code == STILL_ACTIVE as u32 {
            ProcessPresence::Alive
        } else {
            ProcessPresence::Dead
        }
    }
}

#[cfg(unix)]
fn inspect_process_platform(pid: u32) -> ProcessPresence {
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if rc == 0 {
        return ProcessPresence::Alive;
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(code) if code == libc::ESRCH => ProcessPresence::Dead,
        _ => ProcessPresence::Unknown,
    }
}

#[cfg(not(any(windows, unix)))]
fn inspect_process_platform(_pid: u32) -> ProcessPresence {
    ProcessPresence::Unknown
}

pub fn has_path_separator(command: &str) -> bool {
    command.contains('/') || command.contains('\\')
}

fn env_lookup_ci<'a>(env: &'a EnvMap, key: &str) -> Option<&'a str> {
    if let Some(val) = env.get(key) {
        return Some(val.as_str());
    }
    env.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

pub fn env_path_key_for(env: &EnvMap, platform: PlatformKind) -> &'static str {
    if env.contains_key("PATH") {
        return "PATH";
    }
    if env.contains_key("Path") {
        return "Path";
    }
    if env.contains_key("path") {
        return if platform == PlatformKind::Windows {
            "path"
        } else {
            "PATH"
        };
    }
    "PATH"
}

pub fn windows_path_extensions(env: &EnvMap) -> Vec<String> {
    let Some(raw) = env_lookup_ci(env, "PATHEXT") else {
        return DEFAULT_WINDOWS_PATH_EXTENSIONS
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
    };
    if raw.trim().is_empty() {
        return DEFAULT_WINDOWS_PATH_EXTENSIONS
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
    }
    let mut seen = HashSet::new();
    let mut parsed = Vec::new();
    for entry in raw.split(';') {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        let normalized = if trimmed.starts_with('.') {
            trimmed.to_ascii_uppercase()
        } else {
            format!(".{}", trimmed.to_ascii_uppercase())
        };
        if seen.insert(normalized.clone()) {
            parsed.push(normalized);
        }
    }
    if parsed.is_empty() {
        DEFAULT_WINDOWS_PATH_EXTENSIONS
            .iter()
            .map(|s| (*s).to_owned())
            .collect()
    } else {
        parsed
    }
}

pub fn path_entries(env: &EnvMap, platform: PlatformKind) -> Vec<String> {
    let path_val = env
        .get("PATH")
        .or_else(|| env.get("Path"))
        .or_else(|| env.get("path"));
    let Some(raw) = path_val else {
        return if platform == PlatformKind::Windows {
            Vec::new()
        } else {
            DEFAULT_POSIX_PATH_ENTRIES
                .iter()
                .map(|s| (*s).to_owned())
                .collect()
        };
    };
    if raw.is_empty() {
        return Vec::new();
    }
    let sep = if platform == PlatformKind::Windows {
        ';'
    } else {
        ':'
    };
    raw.split(sep)
        .map(|entry| entry.trim().trim_matches('"').to_owned())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn extension_of(command: &str) -> &str {
    let base_start = command.rfind(['/', '\\']).map(|idx| idx + 1).unwrap_or(0);
    let base = &command[base_start..];
    match base.rfind('.') {
        Some(dot) if dot > 0 => &base[dot..],
        _ => "",
    }
}

pub fn executable_name_candidates(
    command: &str,
    platform: PlatformKind,
    env: &EnvMap,
    allow_extensionless: bool,
) -> Vec<String> {
    if platform != PlatformKind::Windows {
        return vec![command.to_owned()];
    }

    let path_exts = windows_path_extensions(env);
    let ext = extension_of(command);
    let norm_ext = ext.to_ascii_uppercase();
    let is_direct = DEFAULT_WINDOWS_PATH_EXTENSIONS.contains(&norm_ext.as_str());

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push_unique = |val: String| {
        if seen.insert(val.clone()) {
            out.push(val);
        }
    };

    if !ext.is_empty() && (path_exts.contains(&norm_ext) || is_direct) {
        let stem = &command[..command.len() - ext.len()];
        push_unique(command.to_owned());
        push_unique(format!("{stem}{norm_ext}"));
        push_unique(format!("{stem}{}", norm_ext.to_ascii_lowercase()));
        return out;
    }

    if allow_extensionless {
        push_unique(command.to_owned());
    }
    for path_ext in path_exts {
        push_unique(format!("{command}{path_ext}"));
        push_unique(format!("{command}{}", path_ext.to_ascii_lowercase()));
    }
    out
}

fn is_absolute_for_platform(path: &str, platform: PlatformKind) -> bool {
    match platform {
        PlatformKind::Posix => path.starts_with('/'),
        PlatformKind::Windows => {
            let bytes = path.as_bytes();
            (bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && (bytes[2] == b'\\' || bytes[2] == b'/'))
                || path.starts_with("\\\\")
                || path.starts_with("//")
        }
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !out.is_absolute() {
                    out.push(comp);
                }
            }
            other => out.push(other),
        }
    }
    out
}

fn resolve_against(base: &Path, target: &Path) -> PathBuf {
    if target.is_absolute() {
        normalize_lexical(target)
    } else {
        normalize_lexical(&base.join(target))
    }
}

fn is_same_or_inside(parent: &Path, candidate: &Path, platform: PlatformKind) -> bool {
    let p_norm = normalize_lexical(parent);
    let c_norm = normalize_lexical(candidate);
    if platform == PlatformKind::Windows {
        let p_str = p_norm
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        let c_str = c_norm
            .to_string_lossy()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        c_str == p_str || c_str.starts_with(&format!("{p_str}\\"))
    } else {
        c_norm == p_norm || c_norm.starts_with(&p_norm)
    }
}

fn is_executable_file_in(
    file_path: &str,
    platform: PlatformKind,
    cwd: &Path,
    path_exts: &[String],
) -> bool {
    let candidate_path = Path::new(file_path);
    let stat_path = resolve_against(cwd, candidate_path);
    let Ok(meta) = std::fs::metadata(&stat_path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if platform == PlatformKind::Windows {
        let ext = extension_of(file_path).to_ascii_uppercase();
        return !ext.is_empty()
            && (path_exts.contains(&ext)
                || DEFAULT_WINDOWS_PATH_EXTENSIONS.contains(&ext.as_str()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn resolve_executable(command: &str, options: &ExecutableLookupOptions) -> Option<String> {
    let platform = options.platform.unwrap_or_else(PlatformKind::current);
    let owned_env;
    let env = match &options.env {
        Some(e) => e,
        None => {
            owned_env = current_env_map();
            &owned_env
        }
    };
    let cwd = options
        .cwd
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd_norm = normalize_lexical(&cwd);
    let path_exts = if platform == PlatformKind::Windows {
        windows_path_extensions(env)
    } else {
        Vec::new()
    };
    let allow_relative = options.allow_relative_path_entries.unwrap_or(true);
    let excluded: Vec<PathBuf> = options
        .excluded_directories
        .iter()
        .map(|d| resolve_against(&cwd_norm, d))
        .collect();
    // A link outside an excluded root may still lead into it.
    let real_excluded: Vec<PathBuf> = excluded
        .iter()
        .filter_map(|d| std::fs::canonicalize(d).ok())
        .collect();

    let names = executable_name_candidates(
        command,
        platform,
        env,
        options.allow_extensionless_on_windows,
    );

    if has_path_separator(command) {
        for name in names {
            if is_executable_file_in(&name, platform, &cwd_norm, &path_exts) {
                return Some(name);
            }
        }
        return None;
    }

    for dir in path_entries(env, platform) {
        if !allow_relative && !is_absolute_for_platform(&dir, platform) {
            continue;
        }
        let resolved_dir = resolve_against(&cwd_norm, Path::new(&dir));
        if platform == PlatformKind::Windows {
            let cwd_lower = cwd_norm
                .to_string_lossy()
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_ascii_lowercase();
            let dir_lower = resolved_dir
                .to_string_lossy()
                .replace('/', "\\")
                .trim_end_matches('\\')
                .to_ascii_lowercase();
            if cwd_lower == dir_lower {
                continue;
            }
        }
        if excluded
            .iter()
            .any(|ex| is_same_or_inside(ex, &resolved_dir, platform))
        {
            continue;
        }
        for name in &names {
            let candidate = Path::new(&dir).join(name);
            let candidate_str = candidate.to_string_lossy().into_owned();
            if is_executable_file_in(&candidate_str, platform, &cwd_norm, &path_exts)
                && !std::fs::canonicalize(resolve_against(&cwd_norm, &candidate)).is_ok_and(
                    |real| {
                        real_excluded
                            .iter()
                            .any(|ex| is_same_or_inside(ex, &real, platform))
                    },
                )
            {
                return Some(candidate_str);
            }
        }
    }

    None
}

pub fn resolve_provider_executable(
    command: &str,
    options: &ExecutableLookupOptions,
) -> Option<String> {
    if has_path_separator(command) {
        return resolve_executable(command, options);
    }
    let cwd = options
        .cwd
        .clone()
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let mut strict = options.clone();
    strict.allow_relative_path_entries = Some(false);
    strict.excluded_directories.push(cwd);
    resolve_executable(command, &strict)
}

fn trim_non_empty(val: Option<&str>) -> Option<String> {
    val.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

pub fn resolve_windows_system_root(env: &EnvMap) -> String {
    trim_non_empty(env_lookup_ci(env, "SystemRoot")).unwrap_or_else(|| "C:\\Windows".to_owned())
}

pub fn resolve_windows_system_executable(relative_segments: &[&str], env: &EnvMap) -> String {
    let mut path = resolve_windows_system_root(env)
        .trim_end_matches(['\\', '/'])
        .to_owned();
    for seg in relative_segments {
        path.push('\\');
        path.push_str(seg);
    }
    path
}

pub fn resolve_windows_comspec(env: &EnvMap) -> String {
    trim_non_empty(env_lookup_ci(env, "ComSpec"))
        .unwrap_or_else(|| resolve_windows_system_executable(&["System32", "cmd.exe"], env))
}

pub fn resolve_windows_wsl_executable(env: &EnvMap) -> String {
    resolve_windows_system_executable(&["System32", "wsl.exe"], env)
}

pub fn resolve_windows_powershell_executable(env: &EnvMap) -> String {
    resolve_windows_system_executable(
        &["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
        env,
    )
}

pub fn parse_windows_wsl_unc_path(value: &str) -> Option<WindowsWslUncPath> {
    let trimmed = value.trim();
    let rest = if trimmed.len() >= 16 && trimmed[..16].eq_ignore_ascii_case("\\\\wsl.localhost\\") {
        &trimmed[16..]
    } else if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("\\\\wsl$\\") {
        &trimmed[7..]
    } else {
        return None;
    };
    let (distro_raw, suffix) = match rest.find('\\') {
        Some(idx) => (&rest[..idx], &rest[idx + 1..]),
        None => (rest, ""),
    };
    let distribution = distro_raw.trim();
    if distribution.is_empty() {
        return None;
    }
    let segments: Vec<&str> = suffix.split('\\').filter(|s| !s.is_empty()).collect();
    let linux_path = if segments.is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", segments.join("/"))
    };
    Some(WindowsWslUncPath {
        distribution: distribution.to_owned(),
        linux_path,
    })
}

pub fn is_windows_batch_command(command: &str) -> bool {
    let ext = extension_of(command);
    ext.eq_ignore_ascii_case(".cmd") || ext.eq_ignore_ascii_case(".bat")
}

fn quote_windows_batch_token(token: &str, label: &str) -> Result<String, ProcessLaunchError> {
    if token.contains(['\r', '\n', '&', '|', '<', '>', '^', '%']) {
        return Err(ProcessLaunchError::UnsafeBatchCommand(format!(
            "Cannot safely execute Windows batch {label} containing cmd.exe control characters."
        )));
    }
    Ok(format!("\"{}\"", token.replace('"', "\"\"")))
}

pub fn build_windows_batch_command_args(
    command: &str,
    args: &[String],
) -> Result<Vec<String>, ProcessLaunchError> {
    let mut parts = Vec::with_capacity(args.len() + 2);
    parts.push("call".to_owned());
    parts.push(quote_windows_batch_token(command, "command")?);
    for arg in args {
        parts.push(quote_windows_batch_token(arg, "argument")?);
    }
    let command_line = parts.join(" ");
    Ok(vec![
        "/d".to_owned(),
        "/s".to_owned(),
        "/v:off".to_owned(),
        "/c".to_owned(),
        command_line,
    ])
}

pub fn is_command_not_found_exit(code: Option<i32>, stderr: &str, platform: PlatformKind) -> bool {
    if platform != PlatformKind::Windows {
        return false;
    }
    if code == Some(WINDOWS_COMMAND_NOT_FOUND_EXIT_CODE) {
        return true;
    }
    stderr
        .to_ascii_lowercase()
        .contains("is not recognized as an internal or external command")
}

fn explicit_powershell_script(
    command: &str,
    platform: PlatformKind,
    cwd: Option<&Path>,
) -> Option<String> {
    if platform != PlatformKind::Windows
        || !has_path_separator(command)
        || !extension_of(command).eq_ignore_ascii_case(".ps1")
    {
        return None;
    }
    let base = cwd
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."));
    let script_path = resolve_against(&base, Path::new(command));
    if std::fs::metadata(&script_path).is_ok_and(|m| m.is_file()) {
        Some(command.to_owned())
    } else {
        None
    }
}

pub fn prepare_process(
    command: &str,
    args: &[String],
    input: &ProcessLaunchInput,
) -> Result<ProcessLaunchPlan, ProcessLaunchError> {
    let platform = input.platform.unwrap_or_else(PlatformKind::current);
    let owned_env;
    let env = match &input.env {
        Some(e) => e,
        None => {
            owned_env = current_env_map();
            &owned_env
        }
    };

    if platform == PlatformKind::Windows {
        if let Some(cwd) = &input.cwd {
            if let Some(wsl) = parse_windows_wsl_unc_path(&cwd.to_string_lossy()) {
                let mut wsl_args = vec![
                    "--distribution".to_owned(),
                    wsl.distribution,
                    "--cd".to_owned(),
                    wsl.linux_path,
                    "--exec".to_owned(),
                    command.to_owned(),
                ];
                wsl_args.extend(args.iter().cloned());
                return Ok(ProcessLaunchPlan {
                    command: resolve_windows_wsl_executable(env),
                    args: wsl_args,
                    windows_hide: !input.show_window,
                    windows_verbatim_arguments: false,
                    requested_command: command.to_owned(),
                    resolved_command: command.to_owned(),
                    execution_backend: ProcessExecutionBackend::Wsl,
                });
            }
        }
    }

    if input.require_executable {
        if let Some(cwd) = &input.cwd {
            match std::fs::metadata(cwd) {
                Ok(meta) if meta.is_dir() => {}
                _ => {
                    return Err(ProcessLaunchError::WorkingDirectoryNotFound(
                        cwd.to_string_lossy().into_owned(),
                    ));
                }
            }
        }
    }

    let lookup_opts = ExecutableLookupOptions {
        platform: Some(platform),
        env: Some(env.clone()),
        cwd: input.cwd.clone(),
        ..Default::default()
    };
    let resolved = explicit_powershell_script(command, platform, input.cwd.as_deref())
        .or_else(|| resolve_executable(command, &lookup_opts));

    if input.require_executable && resolved.is_none() {
        return Err(ProcessLaunchError::ExecutableNotFound(command.to_owned()));
    }
    let resolved_command = resolved.unwrap_or_else(|| command.to_owned());

    if platform != PlatformKind::Windows {
        return Ok(ProcessLaunchPlan {
            command: resolved_command.clone(),
            args: args.to_vec(),
            windows_hide: false,
            windows_verbatim_arguments: false,
            requested_command: command.to_owned(),
            resolved_command,
            execution_backend: ProcessExecutionBackend::Native,
        });
    }

    if extension_of(&resolved_command).eq_ignore_ascii_case(".ps1") {
        let mut ps_args = vec![
            "-NoProfile".to_owned(),
            "-ExecutionPolicy".to_owned(),
            "Bypass".to_owned(),
            "-File".to_owned(),
            resolved_command.clone(),
        ];
        ps_args.extend(args.iter().cloned());
        return Ok(ProcessLaunchPlan {
            command: resolve_windows_powershell_executable(env),
            args: ps_args,
            windows_hide: !input.show_window,
            windows_verbatim_arguments: false,
            requested_command: command.to_owned(),
            resolved_command,
            execution_backend: ProcessExecutionBackend::Native,
        });
    }

    if !is_windows_batch_command(&resolved_command) {
        return Ok(ProcessLaunchPlan {
            command: resolved_command.clone(),
            args: args.to_vec(),
            windows_hide: !input.show_window,
            windows_verbatim_arguments: false,
            requested_command: command.to_owned(),
            resolved_command,
            execution_backend: ProcessExecutionBackend::Native,
        });
    }

    let batch_args = build_windows_batch_command_args(&resolved_command, args)?;
    Ok(ProcessLaunchPlan {
        command: resolve_windows_comspec(env),
        args: batch_args,
        windows_hide: !input.show_window,
        windows_verbatim_arguments: true,
        requested_command: command.to_owned(),
        resolved_command,
        execution_backend: ProcessExecutionBackend::Native,
    })
}

fn apply_plan_to_std_command(cmd: &mut StdCommand, plan: &ProcessLaunchPlan) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if plan.windows_hide {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if plan.windows_verbatim_arguments && plan.args.len() == 5 {
            cmd.args(&plan.args[..4]);
            cmd.raw_arg(&plan.args[4]);
            return;
        }
    }
    cmd.args(&plan.args);
}

fn apply_plan_to_tokio_command(
    cmd: &mut TokioCommand,
    plan: &ProcessLaunchPlan,
    own_process_group: bool,
) {
    #[cfg(windows)]
    {
        let _ = own_process_group;
        if plan.windows_hide {
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if plan.windows_verbatim_arguments && plan.args.len() == 5 {
            cmd.args(&plan.args[..4]);
            cmd.raw_arg(&plan.args[4]);
            return;
        }
    }
    #[cfg(unix)]
    {
        if own_process_group && plan.execution_backend == ProcessExecutionBackend::Native {
            cmd.process_group(0);
        }
    }
    cmd.args(&plan.args);
}

pub fn run_command_sync(
    command: &str,
    args: &[String],
    cwd: Option<&Path>,
    env: Option<&EnvMap>,
    timeout: Duration,
    max_output_bytes: usize,
) -> SyncCommandOutput {
    let input = ProcessLaunchInput {
        cwd: cwd.map(PathBuf::from),
        env: env.cloned(),
        require_executable: true,
        ..Default::default()
    };
    let plan = match prepare_process(command, args, &input) {
        Ok(p) => p,
        Err(err) => {
            return SyncCommandOutput {
                status: None,
                stdout: String::new(),
                stdout_truncated: false,
                stderr: String::new(),
                stderr_truncated: false,
                error: Some(err.to_string()),
            };
        }
    };

    let mut cmd = StdCommand::new(&plan.command);
    apply_plan_to_std_command(&mut cmd, &plan);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    if let Some(env_map) = env {
        cmd.env_clear();
        cmd.envs(env_map);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return SyncCommandOutput {
                status: None,
                stdout: String::new(),
                stdout_truncated: false,
                stderr: String::new(),
                stderr_truncated: false,
                error: Some(err.to_string()),
            };
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || read_bounded_std(stdout_pipe, max_output_bytes));
    let stderr_handle = std::thread::spawn(move || read_bounded_std(stderr_pipe, max_output_bytes));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(exit_status)) => break Some(exit_status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => break None,
        }
    };

    let (stdout_bytes, stdout_truncated) = stdout_handle.join().unwrap_or_default();
    let (stderr_bytes, stderr_truncated) = stderr_handle.join().unwrap_or_default();

    SyncCommandOutput {
        status: status.and_then(|s| s.code()),
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stdout_truncated,
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        stderr_truncated,
        error: if timed_out {
            Some("Command timed out.".to_owned())
        } else {
            None
        },
    }
}

fn read_bounded_std(pipe: Option<impl std::io::Read>, limit: usize) -> (Vec<u8>, bool) {
    let Some(mut reader) = pipe else {
        return (Vec::new(), false);
    };
    let mut out = Vec::new();
    let mut truncated = false;
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n > limit {
                    truncated = true;
                    let rem = limit.saturating_sub(out.len());
                    if rem > 0 {
                        out.extend_from_slice(&buf[..rem]);
                    }
                } else {
                    out.extend_from_slice(&buf[..n]);
                }
            }
            Err(_) => break,
        }
    }
    (out, truncated)
}

// Windows children inherit every inheritable handle, so a detached server would
// otherwise hold the launching CLI's stdout pipe open and block its reader.
// Stdio::inherit duplicates handles, so clearing the flag on the originals is safe.
#[cfg(windows)]
fn stop_std_handle_inheritance() {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            // SAFETY: GetStdHandle returns a process-owned handle or null/invalid,
            // and SetHandleInformation fails harmlessly on those.
            unsafe { SetHandleInformation(GetStdHandle(id), HANDLE_FLAG_INHERIT, 0) };
        }
    });
}

#[derive(Debug, Clone)]
pub struct AsyncSpawnOptions {
    pub cwd: Option<PathBuf>,
    pub env: Option<EnvMap>,
    pub own_process_group: bool,
    pub show_window: bool,
    pub require_executable: bool,
    pub pipe_stdin: bool,
}

impl Default for AsyncSpawnOptions {
    fn default() -> Self {
        Self {
            cwd: None,
            env: None,
            own_process_group: true,
            show_window: false,
            require_executable: true,
            pipe_stdin: false,
        }
    }
}

pub fn spawn_async_command(
    command: &str,
    args: &[String],
    options: &AsyncSpawnOptions,
) -> Result<(Child, ProcessLaunchPlan), ProcessLaunchError> {
    let launch_input = ProcessLaunchInput {
        platform: None,
        cwd: options.cwd.clone(),
        env: options.env.clone(),
        show_window: options.show_window,
        require_executable: options.require_executable,
    };
    let plan = prepare_process(command, args, &launch_input)?;
    let mut cmd = TokioCommand::new(&plan.command);
    apply_plan_to_tokio_command(&mut cmd, &plan, options.own_process_group);
    if let Some(dir) = &options.cwd {
        cmd.current_dir(dir);
    }
    if let Some(env_map) = &options.env {
        cmd.env_clear();
        cmd.envs(env_map);
    }
    cmd.stdin(if options.pipe_stdin {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    #[cfg(windows)]
    stop_std_handle_inheritance();

    let child = cmd
        .spawn()
        .map_err(|err| ProcessLaunchError::SpawnFailed(err.to_string()))?;
    Ok((child, plan))
}

#[derive(Debug, Clone)]
pub struct AsyncCommandResult {
    pub status: Option<i32>,
    pub stdout: String,
    pub stdout_truncated: bool,
    pub stderr: String,
    pub stderr_truncated: bool,
    pub error: Option<String>,
}

async fn read_bounded_async<R: AsyncRead + Unpin>(
    pipe: Option<R>,
    limit: usize,
    fail_on_overflow: bool,
    overflow_tx: Option<tokio::sync::oneshot::Sender<()>>,
) -> (Vec<u8>, bool) {
    let Some(mut reader) = pipe else {
        return (Vec::new(), false);
    };
    let mut out = Vec::new();
    let mut truncated = false;
    let mut overflow_tx = overflow_tx;
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n > limit {
                    truncated = true;
                    if fail_on_overflow {
                        if let Some(tx) = overflow_tx.take() {
                            let _ = tx.send(());
                        }
                        break;
                    }
                    let rem = limit.saturating_sub(out.len());
                    if rem > 0 {
                        out.extend_from_slice(&buf[..rem]);
                    }
                } else {
                    out.extend_from_slice(&buf[..n]);
                }
            }
            Err(_) => break,
        }
    }
    (out, truncated)
}

#[derive(Debug, Clone)]
pub struct RunAsyncOptions {
    pub cwd: PathBuf,
    pub env: Option<EnvMap>,
    pub timeout: Duration,
    pub max_stdout_bytes: usize,
    pub max_stderr_bytes: usize,
    pub fail_on_overflow: bool,
    pub own_process_group: bool,
    pub excluded_directories: Vec<PathBuf>,
    pub stdin_bytes: Option<Vec<u8>>,
}

pub async fn run_async_command(
    command: &str,
    args: &[String],
    options: &RunAsyncOptions,
    mut cancel: Option<watch::Receiver<bool>>,
) -> AsyncCommandResult {
    if let Some(ref rx) = cancel {
        if *rx.borrow() {
            return AsyncCommandResult {
                status: None,
                stdout: String::new(),
                stdout_truncated: false,
                stderr: String::new(),
                stderr_truncated: false,
                error: Some("Command cancelled.".to_owned()),
            };
        }
    }

    let lookup = ExecutableLookupOptions {
        env: options.env.clone(),
        cwd: Some(options.cwd.clone()),
        excluded_directories: options.excluded_directories.clone(),
        ..Default::default()
    };
    let Some(resolved) = resolve_provider_executable(command, &lookup) else {
        return AsyncCommandResult {
            status: None,
            stdout: String::new(),
            stdout_truncated: false,
            stderr: String::new(),
            stderr_truncated: false,
            error: Some(format!("{command} executable was not found on PATH.")),
        };
    };

    let spawn_opts = AsyncSpawnOptions {
        cwd: Some(options.cwd.clone()),
        env: options.env.clone(),
        own_process_group: options.own_process_group,
        show_window: false,
        require_executable: true,
        pipe_stdin: options.stdin_bytes.is_some(),
    };
    let (mut child, _) = match spawn_async_command(&resolved, args, &spawn_opts) {
        Ok(pair) => pair,
        Err(err) => {
            return AsyncCommandResult {
                status: None,
                stdout: String::new(),
                stdout_truncated: false,
                stderr: String::new(),
                stderr_truncated: false,
                error: Some(err.to_string()),
            };
        }
    };

    if let Some(bytes) = &options.stdin_bytes {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(bytes).await;
            let _ = stdin.shutdown().await;
        }
    }

    let (overflow_tx, overflow_rx) = tokio::sync::oneshot::channel::<()>();
    let (overflow_tx2, overflow_rx2) = tokio::sync::oneshot::channel::<()>();

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let max_out = options.max_stdout_bytes;
    let max_err = options.max_stderr_bytes;
    let fail_on_overflow = options.fail_on_overflow;

    let stdout_task = tokio::spawn(async move {
        read_bounded_async(stdout_pipe, max_out, fail_on_overflow, Some(overflow_tx)).await
    });
    let stderr_task = tokio::spawn(async move {
        read_bounded_async(stderr_pipe, max_err, fail_on_overflow, Some(overflow_tx2)).await
    });

    let sleep = tokio::time::sleep(options.timeout);
    tokio::pin!(sleep);

    let mut error: Option<String> = None;
    let mut exit_code: Option<i32> = None;

    tokio::select! {
        res = child.wait() => {
            match res {
                Ok(status) => exit_code = status.code(),
                Err(err) => error = Some(err.to_string()),
            }
        }
        _ = &mut sleep => {
            error = Some("Command timed out.".to_owned());
            let _ = terminate_owned_process_tree(&mut child, OwnedProcessTreeTerminationOptions::default()).await;
        }
        Ok(()) = overflow_rx => {
            error = Some("Command output exceeded its limit.".to_owned());
            let _ = terminate_owned_process_tree(&mut child, OwnedProcessTreeTerminationOptions::default()).await;
        }
        Ok(()) = overflow_rx2 => {
            error = Some("Command stderr exceeded its limit.".to_owned());
            let _ = terminate_owned_process_tree(&mut child, OwnedProcessTreeTerminationOptions::default()).await;
        }
        _ = async {
            if let Some(ref mut rx) = cancel {
                while !*rx.borrow() {
                    if rx.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } else {
                std::future::pending::<()>().await;
            }
        } => {
            error = Some("Command cancelled.".to_owned());
            let _ = terminate_owned_process_tree(&mut child, OwnedProcessTreeTerminationOptions::default()).await;
        }
    }

    let (stdout_bytes, stdout_truncated) = stdout_task.await.unwrap_or_default();
    let (stderr_bytes, stderr_truncated) = stderr_task.await.unwrap_or_default();

    AsyncCommandResult {
        status: exit_code,
        stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
        stdout_truncated,
        stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
        stderr_truncated,
        error,
    }
}

async fn wait_for_child_close(child: &mut Child, timeout: Duration) -> bool {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return true;
    }
    tokio::time::timeout(timeout, child.wait())
        .await
        .is_ok_and(|res| res.is_ok())
}

/// Handles to a root process and its descendants. An open handle keeps its PID from being reused,
/// so a later scan cannot take a stranger for a member. Each handle is paired with its process's
/// creation time. `None` marks a process that had already exited.
#[cfg(windows)]
#[derive(Default)]
struct ProcessTree {
    members: std::collections::HashMap<u32, Option<(std::os::windows::io::OwnedHandle, u64)>>,
    unreadable: bool,
}

#[cfg(windows)]
impl ProcessTree {
    /// Adds the running processes that descend from `root` or from an earlier member.
    fn scan(&mut self, root: u32) {
        let Some(processes) = running_processes() else {
            self.unreadable = true;
            return;
        };
        self.add(root, 0);
        let mut grew = true;
        while grew {
            grew = false;
            for &(pid, parent) in &processes {
                if pid == 0 || self.members.contains_key(&pid) {
                    continue;
                }
                match self.members.get(&parent) {
                    Some(Some((_, created))) => {
                        let created = *created;
                        grew |= self.add(pid, created);
                    }
                    // Without the parent's creation time the link cannot be checked.
                    Some(None) => self.unreadable = true,
                    None => {}
                }
            }
        }
    }

    /// Records `pid` unless it was created before `parent_created`. Windows keeps a dead parent's
    /// PID on its children and reuses it, so an older process only looks like a child.
    fn add(&mut self, pid: u32, parent_created: u64) -> bool {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_INVALID_PARAMETER, FILETIME};
        use windows_sys::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        };

        if self.members.contains_key(&pid) {
            return false;
        }
        let access = PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
        let handle = unsafe { OpenProcess(access, 0, pid) };
        let member = if handle.is_null() {
            self.unreadable |= unsafe { GetLastError() } != ERROR_INVALID_PARAMETER;
            None
        } else {
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            let mut times: [FILETIME; 4] = unsafe { std::mem::zeroed() };
            let [created, exit, kernel, user] = &mut times;
            if unsafe { GetProcessTimes(handle.as_raw_handle(), created, exit, kernel, user) } == 0
            {
                self.unreadable = true;
                return false;
            }
            let created =
                u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime);
            if created < parent_created {
                return false;
            }
            Some((handle, created))
        };
        self.members.insert(pid, member);
        true
    }

    fn exited(&self) -> bool {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::WaitForSingleObject;

        !self.unreadable
            && self.members.values().flatten().all(|(handle, _)| unsafe {
                WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_OBJECT_0
            })
    }
}

/// Every running process as `(pid, parent pid)`.
#[cfg(windows)]
fn running_processes() -> Option<Vec<(u32, u32)>> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = vec![];
        let mut more = Process32FirstW(snapshot.as_raw_handle(), &mut entry);
        while more != 0 {
            found.push((entry.th32ProcessID, entry.th32ParentProcessID));
            more = Process32NextW(snapshot.as_raw_handle(), &mut entry);
        }
        Some(found)
    }
}

#[cfg(windows)]
async fn wait_for_tree_exit(tree: &mut ProcessTree, root: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        tree.scan(root);
        if tree.exited() {
            return true;
        }
        if tree.unreadable || Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[cfg(unix)]
fn process_group_exists(pgid: u32) -> Option<bool> {
    let rc = unsafe { libc::kill(-(pgid as libc::pid_t), 0) };
    if rc == 0 {
        return Some(true);
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(code) if code == libc::ESRCH => Some(false),
        _ => None,
    }
}

#[cfg(unix)]
fn signal_process_group(pgid: u32, signal: libc::c_int) -> bool {
    let rc = unsafe { libc::kill(-(pgid as libc::pid_t), signal) };
    if rc == 0 {
        return true;
    }
    matches!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(code) if code == libc::ESRCH
    )
}

#[cfg(unix)]
async fn wait_for_process_group_exit(pgid: u32, timeout_ms: u64, poll_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    while Instant::now() <= deadline {
        match process_group_exists(pgid) {
            Some(false) => return true,
            None => return false,
            Some(true) => tokio::time::sleep(Duration::from_millis(poll_ms)).await,
        }
    }
    process_group_exists(pgid) == Some(false)
}

pub fn taskkill_command_for_pid(pid: u32, env: &EnvMap) -> (String, Vec<String>) {
    (
        resolve_windows_system_executable(&["System32", "taskkill.exe"], env),
        vec![
            "/PID".to_owned(),
            pid.to_string(),
            "/T".to_owned(),
            "/F".to_owned(),
        ],
    )
}

pub async fn terminate_owned_process_tree(
    child: &mut Child,
    options: OwnedProcessTreeTerminationOptions,
) -> OwnedProcessTreeTermination {
    let Some(pid) = child.id() else {
        return OwnedProcessTreeTermination {
            signal_sent: false,
            tree_exited: false,
            escalated: false,
        };
    };
    if pid <= 1 || pid == std::process::id() || matches!(child.try_wait(), Ok(Some(_))) {
        return OwnedProcessTreeTermination {
            signal_sent: false,
            tree_exited: false,
            escalated: false,
        };
    }

    let platform = options.platform.unwrap_or_else(PlatformKind::current);
    if platform == PlatformKind::Windows {
        let env = current_env_map();
        let (taskkill, tk_args) = taskkill_command_for_pid(pid, &env);
        // Taken before the kill, while the parent links are intact.
        #[cfg(windows)]
        let mut tree = ProcessTree::default();
        #[cfg(windows)]
        tree.scan(pid);
        let result = tokio::task::spawn_blocking(move || {
            run_command_sync(
                &taskkill,
                &tk_args,
                None,
                None,
                Duration::from_millis(3_000),
                16_384,
            )
        })
        .await;
        let signal_sent = matches!(
            result,
            Ok(SyncCommandOutput {
                status: Some(0),
                error: None,
                ..
            })
        );
        if !signal_sent {
            let _ = child.start_kill();
        }
        let closed = wait_for_child_close(child, Duration::from_millis(3_000)).await;
        // taskkill ends children first, so a wrapper shell can exit by itself before taskkill
        // reaches it, which fails the command although nothing survived. Ask the processes.
        #[cfg(windows)]
        let confirmed =
            signal_sent || wait_for_tree_exit(&mut tree, pid, Duration::from_millis(3_000)).await;
        #[cfg(not(windows))]
        let confirmed = signal_sent;
        return OwnedProcessTreeTermination {
            signal_sent,
            tree_exited: confirmed && closed,
            escalated: true,
        };
    }

    #[cfg(unix)]
    {
        let term_sent = signal_process_group(pid, libc::SIGTERM);
        if !term_sent {
            return OwnedProcessTreeTermination {
                signal_sent: false,
                tree_exited: false,
                escalated: false,
            };
        }
        if wait_for_process_group_exit(pid, options.term_grace_ms, options.poll_ms).await {
            let closed = wait_for_child_close(
                child,
                Duration::from_millis(options.term_grace_ms + options.kill_wait_ms + 500),
            )
            .await;
            return OwnedProcessTreeTermination {
                signal_sent: true,
                tree_exited: closed,
                escalated: false,
            };
        }
        let kill_sent = signal_process_group(pid, libc::SIGKILL);
        let group_exited = kill_sent
            && wait_for_process_group_exit(pid, options.kill_wait_ms, options.poll_ms).await;
        let closed =
            wait_for_child_close(child, Duration::from_millis(options.kill_wait_ms + 500)).await;
        OwnedProcessTreeTermination {
            signal_sent: kill_sent,
            tree_exited: group_exited && closed,
            escalated: true,
        }
    }

    #[cfg(not(unix))]
    {
        let _ = child.kill().await;
        OwnedProcessTreeTermination {
            signal_sent: true,
            tree_exited: true,
            escalated: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspect_process_handles_reserved_current_and_dead_pids() {
        assert_eq!(inspect_process(0), ProcessPresence::Unknown);
        assert_eq!(inspect_process(1), ProcessPresence::Unknown);
        assert_eq!(inspect_process(u32::MAX), ProcessPresence::Unknown);
        assert_eq!(inspect_process(std::process::id()), ProcessPresence::Alive);

        let dead_pid = if cfg!(windows) {
            let mut child = StdCommand::new(resolve_windows_comspec(&current_env_map()))
                .args(["/d", "/c", "exit", "0"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn short-lived process");
            let pid = child.id();
            let _ = child.wait();
            pid
        } else {
            let mut child = StdCommand::new("/bin/sh")
                .args(["-c", "exit 0"])
                .spawn()
                .expect("spawn short-lived process");
            let pid = child.id();
            let _ = child.wait();
            pid
        };
        assert_eq!(inspect_process(dead_pid), ProcessPresence::Dead);
    }

    #[cfg(windows)]
    #[test]
    fn a_surviving_grandchild_keeps_the_tree_running() {
        let env = current_env_map();
        let mut shell = StdCommand::new(resolve_windows_comspec(&env))
            .args(["/d", "/c", "ping -n 30 127.0.0.1"])
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn shell");
        let root = shell.id();
        // Output proves ping is running. Keep the pipe open so ping is not stopped by it closing.
        let mut output = shell.stdout.take().unwrap();
        std::io::Read::read_exact(&mut output, &mut [0]).expect("ping output");
        let mut tree = ProcessTree::default();
        tree.scan(root);
        let deadline = Instant::now() + Duration::from_secs(10);
        shell.kill().unwrap();
        shell.wait().unwrap();
        tree.scan(root);
        let survived = !tree.exited();
        for (pid, _) in tree
            .members
            .iter()
            .filter(|(pid, member)| **pid != root && member.is_some())
        {
            let (taskkill, args) = taskkill_command_for_pid(*pid, &env);
            let _ = StdCommand::new(taskkill).args(args).output();
        }
        assert!(survived, "ping outlives its shell");
        while !tree.exited() {
            assert!(Instant::now() < deadline, "the tree never exited");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn rejects_a_linked_path_entry_leading_into_an_excluded_root() {
        let dir = tempfile::tempdir().unwrap();
        let (root, link) = (dir.path().join("root"), dir.path().join("link"));
        std::fs::create_dir(&root).unwrap();
        let name = if cfg!(windows) { "demo.exe" } else { "demo" };
        std::fs::write(root.join(name), "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            std::fs::set_permissions(root.join(name), PermissionsExt::from_mode(0o755)).unwrap();
            symlink(&root, &link).unwrap();
        }
        // A junction needs no privilege, unlike a Windows symlink.
        #[cfg(windows)]
        assert!(StdCommand::new(resolve_windows_comspec(&current_env_map()))
            .args(["/d", "/c", "mklink", "/J"])
            .args([&link, &root])
            .stdout(Stdio::null())
            .status()
            .unwrap()
            .success());

        let resolve = |excluded: PathBuf| {
            resolve_executable(
                "demo",
                &ExecutableLookupOptions {
                    env: Some(EnvMap::from([(
                        "PATH".to_owned(),
                        link.to_string_lossy().into_owned(),
                    )])),
                    excluded_directories: vec![excluded],
                    ..Default::default()
                },
            )
        };
        assert_eq!(resolve(root.clone()), None);
        // A link whose target is outside every excluded root still resolves.
        assert!(resolve(dir.path().join("other")).is_some());
    }

    #[test]
    fn resolves_windows_batch_and_rejects_cwd_hijack() {
        let dir = tempfile::tempdir().unwrap();
        let repo_dir = dir.path().join("repo");
        let bin_dir = dir.path().join("bin with spaces");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();

        let hijack = repo_dir.join("demo.cmd");
        let real = bin_dir.join("demo.cmd");
        std::fs::write(&hijack, "@echo off\r\necho HIJACK\r\n").unwrap();
        std::fs::write(&real, "@echo off\r\necho REAL %*\r\n").unwrap();

        let mut env = EnvMap::new();
        env.insert(
            "PATH".to_owned(),
            format!("{};{}", repo_dir.display(), bin_dir.display()),
        );
        env.insert("PATHEXT".to_owned(), ".COM;.EXE;.BAT;.CMD".to_owned());

        let resolved = resolve_provider_executable(
            "demo",
            &ExecutableLookupOptions {
                platform: Some(PlatformKind::Windows),
                env: Some(env.clone()),
                cwd: Some(repo_dir.clone()),
                ..Default::default()
            },
        )
        .expect("should resolve from bin_dir, not repo_dir");
        assert_eq!(
            resolved.to_ascii_lowercase(),
            real.to_string_lossy().to_ascii_lowercase()
        );

        let plan = prepare_process(
            &real.to_string_lossy(),
            &["hello world".to_owned()],
            &ProcessLaunchInput {
                platform: Some(PlatformKind::Windows),
                cwd: Some(repo_dir.clone()),
                env: Some(env.clone()),
                show_window: false,
                require_executable: true,
            },
        )
        .unwrap();
        assert!(plan.windows_hide);
        assert!(plan.windows_verbatim_arguments);
        assert!(plan.command.to_ascii_lowercase().ends_with("cmd.exe"));
        assert_eq!(&plan.args[..4], &["/d", "/s", "/v:off", "/c"]);
        assert!(plan.args[4].starts_with("call \""));

        let unsafe_err = build_windows_batch_command_args("demo.cmd", &["foo & calc".to_owned()]);
        assert!(unsafe_err.is_err());
    }

    #[test]
    fn parses_wsl_unc_paths() {
        let parsed = parse_windows_wsl_unc_path(r"\\wsl.localhost\Ubuntu\home\user\repo").unwrap();
        assert_eq!(parsed.distribution, "Ubuntu");
        assert_eq!(parsed.linux_path, "/home/user/repo");

        let root = parse_windows_wsl_unc_path(r"\\wsl$\Debian").unwrap();
        assert_eq!(root.distribution, "Debian");
        assert_eq!(root.linux_path, "/");

        assert!(parse_windows_wsl_unc_path(r"C:\Users\demo").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn executes_windows_cmd_shim_in_spaced_directory() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin with spaces");
        std::fs::create_dir_all(&bin).unwrap();
        let script = bin.join("echo-args.cmd");
        std::fs::write(&script, "@echo off\r\necho %~1::%~2\r\n").unwrap();

        let out = run_command_sync(
            &script.to_string_lossy(),
            &["first arg".to_owned(), "second arg".to_owned()],
            Some(dir.path()),
            None,
            Duration::from_secs(5),
            4096,
        );
        assert_eq!(out.error, None);
        assert_eq!(out.status, Some(0));
        assert_eq!(out.stdout.trim(), "first arg::second arg");
    }

    #[test]
    fn builds_taskkill_plan_and_detects_command_not_found() {
        let mut env = EnvMap::new();
        env.insert("SystemRoot".to_owned(), "C:\\Windows".to_owned());
        let (exe, args) = taskkill_command_for_pid(12345, &env);
        assert_eq!(exe, "C:\\Windows\\System32\\taskkill.exe");
        assert_eq!(args, vec!["/PID", "12345", "/T", "/F"]);

        assert!(is_command_not_found_exit(
            Some(9009),
            "",
            PlatformKind::Windows
        ));
        assert!(is_command_not_found_exit(
            Some(1),
            "'foo' is not recognized as an internal or external command",
            PlatformKind::Windows
        ));
        assert!(!is_command_not_found_exit(
            Some(9009),
            "",
            PlatformKind::Posix
        ));
    }
}
