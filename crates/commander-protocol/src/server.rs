use crate::commander::{
    parse_commander_command, CommanderCommand, CommanderEvent, CommanderResult,
};
use crate::provider::{is_iso8601_timestamp, utf16_len, MAX_SAFE_INTEGER};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::str::FromStr;

pub const COMMANDER_SERVER_PROTOCOL_VERSION: u32 = 1;
pub const COMMANDER_SERVER_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
pub const COMMANDER_SERVER_DEFAULT_MAX_QUEUED_EVENTS: usize = 512;
pub const COMMANDER_SERVER_MAX_QUEUED_EVENTS_LIMIT: usize = 65_536;
pub const COMMANDER_SERVER_TOKEN_HEX_LEN: usize = 64;
pub const COMMANDER_SERVER_HOME_ID_HEX_LEN: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ServerProtocolError {
    pub code: &'static str,
    pub message: String,
}

impl ServerProtocolError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid_frame(field: &str, expectation: &str) -> Self {
        Self::new("INVALID_SERVER_MESSAGE", format!("{field} {expectation}"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderServerClientKind {
    Cli,
    Desktop,
    Probe,
}

impl FromStr for CommanderServerClientKind {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "cli" => Ok(Self::Cli),
            "desktop" => Ok(Self::Desktop),
            "probe" => Ok(Self::Probe),
            _ => Err("must be cli, desktop, or probe"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderServerLifecycle {
    OnDemand,
    Daemon,
}

impl FromStr for CommanderServerLifecycle {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "on-demand" => Ok(Self::OnDemand),
            "daemon" => Ok(Self::Daemon),
            _ => Err("must be on-demand or daemon"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum CommanderServerTransport {
    NamedPipe { path: String },
    UnixSocket { path: String },
}

impl CommanderServerTransport {
    pub fn path(&self) -> &str {
        match self {
            Self::NamedPipe { path } | Self::UnixSocket { path } => path,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderServerLockRecord {
    pub protocol_version: u32,
    pub instance_id: String,
    pub home_id: String,
    pub pid: u32,
    pub started_at: String,
    pub lifecycle: CommanderServerLifecycle,
    pub transport: CommanderServerTransport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderServerMetadata {
    pub protocol_version: u32,
    pub instance_id: String,
    pub home_id: String,
    pub home_dir: String,
    pub pid: u32,
    pub started_at: String,
    pub lifecycle: CommanderServerLifecycle,
    pub transport: CommanderServerTransport,
    pub binary_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderServerTokenRecord {
    pub protocol_version: u32,
    pub instance_id: String,
    pub token: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderServerStatus {
    pub protocol_version: u32,
    pub instance_id: String,
    pub home_id: String,
    pub home_dir: String,
    pub pid: u32,
    pub started_at: String,
    pub lifecycle: CommanderServerLifecycle,
    pub transport: CommanderServerTransport,
    pub binary_version: String,
    pub active_connections: u64,
    pub active_requests: u64,
    pub active_subscriptions: u64,
    pub uptime_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum CommanderServerRequest {
    #[serde(rename = "hello", rename_all = "camelCase")]
    Hello {
        protocol_version: u32,
        home_id: String,
        token: String,
        client_kind: CommanderServerClientKind,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_version: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        client_pid: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_queued_events: Option<usize>,
    },
    #[serde(rename = "ping", rename_all = "camelCase")]
    Ping { request_id: String },
    #[serde(rename = "status", rename_all = "camelCase")]
    Status { request_id: String },
    #[serde(rename = "dispatch", rename_all = "camelCase")]
    Dispatch {
        request_id: String,
        command: Box<CommanderCommand>,
    },
    #[serde(rename = "cancel", rename_all = "camelCase")]
    Cancel { request_id: String },
    #[serde(rename = "subscribe", rename_all = "camelCase")]
    Subscribe {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_sequence: Option<u64>,
    },
    #[serde(rename = "unsubscribe", rename_all = "camelCase")]
    Unsubscribe {
        request_id: String,
        subscription_id: String,
    },
    #[serde(rename = "shutdown", rename_all = "camelCase")]
    Shutdown {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        if_idle: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        force: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum CommanderServerReply {
    #[serde(rename = "hello.ok", rename_all = "camelCase")]
    HelloOk {
        protocol_version: u32,
        instance_id: String,
        home_id: String,
        home_dir: String,
        lifecycle: CommanderServerLifecycle,
        max_frame_bytes: usize,
        max_queued_events: usize,
        server_version: String,
    },
    #[serde(rename = "pong", rename_all = "camelCase")]
    Pong { request_id: String, at: String },
    #[serde(rename = "status.ok", rename_all = "camelCase")]
    StatusOk {
        request_id: String,
        status: Box<CommanderServerStatus>,
    },
    #[serde(rename = "event", rename_all = "camelCase")]
    Event {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subscription_id: Option<String>,
        event: Box<CommanderEvent>,
    },
    #[serde(rename = "events.dropped", rename_all = "camelCase")]
    EventsDropped {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subscription_id: Option<String>,
        dropped_count: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        last_event_seq: Option<u64>,
        reason: String,
    },
    #[serde(rename = "result", rename_all = "camelCase")]
    Result {
        request_id: String,
        result: Box<CommanderResult>,
    },
    #[serde(rename = "cancel.ok", rename_all = "camelCase")]
    CancelOk { request_id: String, accepted: bool },
    #[serde(rename = "subscribe.ok", rename_all = "camelCase")]
    SubscribeOk {
        request_id: String,
        subscription_id: String,
    },
    #[serde(rename = "unsubscribe.ok", rename_all = "camelCase")]
    UnsubscribeOk {
        request_id: String,
        subscription_id: String,
        removed: bool,
    },
    #[serde(rename = "shutdown.ok", rename_all = "camelCase")]
    ShutdownOk {
        request_id: String,
        accepted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "error", rename_all = "camelCase")]
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        code: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<Value>,
    },
}

pub fn is_valid_server_token(token: &str) -> bool {
    token.len() == COMMANDER_SERVER_TOKEN_HEX_LEN && token.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_valid_home_id(home_id: &str) -> bool {
    home_id.len() == COMMANDER_SERVER_HOME_ID_HEX_LEN
        && home_id
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn required_home_id(record: &Map<String, Value>) -> Result<String, ServerProtocolError> {
    let home_id = required_string(record, "homeId", COMMANDER_SERVER_HOME_ID_HEX_LEN)?;
    if !is_valid_home_id(&home_id) {
        return Err(ServerProtocolError::invalid_frame(
            "homeId",
            "must be 32 lowercase hexadecimal characters",
        ));
    }
    Ok(home_id)
}

pub fn is_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        match idx {
            8 | 13 | 18 | 23 => {
                if b != b'-' {
                    return false;
                }
            }
            14 => {
                if b != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(b, b'8' | b'9' | b'a' | b'b' | b'A' | b'B') {
                    return false;
                }
            }
            _ => {
                if !b.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

pub fn validate_frame_size(len: usize) -> Result<(), ServerProtocolError> {
    if len == 0 {
        return Err(ServerProtocolError::new(
            "INVALID_FRAME",
            "frame must not be empty",
        ));
    }
    if len > COMMANDER_SERVER_MAX_FRAME_BYTES {
        return Err(ServerProtocolError::new(
            "FRAME_TOO_LARGE",
            format!("frame exceeds {COMMANDER_SERVER_MAX_FRAME_BYTES} bytes"),
        ));
    }
    Ok(())
}

fn as_object<'a>(
    value: &'a Value,
    field: &str,
) -> Result<&'a Map<String, Value>, ServerProtocolError> {
    value
        .as_object()
        .ok_or_else(|| ServerProtocolError::invalid_frame(field, "must be an object"))
}

fn exact_keys(record: &Map<String, Value>, allowed: &[&str]) -> Result<(), ServerProtocolError> {
    for key in record.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(ServerProtocolError::invalid_frame(key, "is not supported"));
        }
    }
    Ok(())
}

fn required_string(
    record: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<String, ServerProtocolError> {
    let Some(s) = record.get(key).and_then(Value::as_str) else {
        return Err(ServerProtocolError::invalid_frame(
            key,
            &format!("must be a non-empty string of at most {max} characters"),
        ));
    };
    let len = utf16_len(s);
    if len == 0 || len > max {
        return Err(ServerProtocolError::invalid_frame(
            key,
            &format!("must be a non-empty string of at most {max} characters"),
        ));
    }
    Ok(s.to_owned())
}

fn optional_string(
    record: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<String>, ServerProtocolError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_string(record, key, max).map(Some)
}

fn required_id(record: &Map<String, Value>, key: &str) -> Result<String, ServerProtocolError> {
    let id = required_string(record, key, 256)?;
    if id.chars().any(char::is_control) {
        return Err(ServerProtocolError::invalid_frame(
            key,
            "must not contain control characters",
        ));
    }
    Ok(id)
}

fn optional_id(
    record: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, ServerProtocolError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_id(record, key).map(Some)
}

fn required_bool(record: &Map<String, Value>, key: &str) -> Result<bool, ServerProtocolError> {
    record
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| ServerProtocolError::invalid_frame(key, "must be boolean"))
}

fn optional_bool(
    record: &Map<String, Value>,
    key: &str,
) -> Result<Option<bool>, ServerProtocolError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_bool(record, key).map(Some)
}

fn required_protocol_version(record: &Map<String, Value>) -> Result<u32, ServerProtocolError> {
    let Some(version) = record.get("protocolVersion").and_then(Value::as_u64) else {
        return Err(ServerProtocolError::invalid_frame(
            "protocolVersion",
            "must be a positive integer",
        ));
    };
    if version != u64::from(COMMANDER_SERVER_PROTOCOL_VERSION) {
        return Err(ServerProtocolError::new(
            "UNSUPPORTED_PROTOCOL_VERSION",
            format!(
                "protocolVersion {version} is not supported (expected {COMMANDER_SERVER_PROTOCOL_VERSION})"
            ),
        ));
    }
    Ok(COMMANDER_SERVER_PROTOCOL_VERSION)
}

fn required_pid(record: &Map<String, Value>, key: &str) -> Result<u32, ServerProtocolError> {
    let Some(n) = record.get(key).and_then(Value::as_u64) else {
        return Err(ServerProtocolError::invalid_frame(
            key,
            "must be a positive 32-bit process ID",
        ));
    };
    let pid = u32::try_from(n).map_err(|_| {
        ServerProtocolError::invalid_frame(key, "must be a positive 32-bit process ID")
    })?;
    if pid == 0 {
        return Err(ServerProtocolError::invalid_frame(
            key,
            "must be a positive 32-bit process ID",
        ));
    }
    Ok(pid)
}

fn optional_pid(
    record: &Map<String, Value>,
    key: &str,
) -> Result<Option<u32>, ServerProtocolError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_pid(record, key).map(Some)
}

fn required_u64(
    record: &Map<String, Value>,
    key: &str,
    min: u64,
    max: u64,
) -> Result<u64, ServerProtocolError> {
    let Some(n) = record.get(key).and_then(Value::as_u64) else {
        return Err(ServerProtocolError::invalid_frame(
            key,
            &format!("must be an integer from {min} to {max}"),
        ));
    };
    if n < min || n > max || n > MAX_SAFE_INTEGER {
        return Err(ServerProtocolError::invalid_frame(
            key,
            &format!("must be an integer from {min} to {max}"),
        ));
    }
    Ok(n)
}

fn optional_u64(
    record: &Map<String, Value>,
    key: &str,
    min: u64,
    max: u64,
) -> Result<Option<u64>, ServerProtocolError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_u64(record, key, min, max).map(Some)
}

fn required_timestamp(
    record: &Map<String, Value>,
    key: &str,
) -> Result<String, ServerProtocolError> {
    let ts = required_string(record, key, 64)?;
    if !is_iso8601_timestamp(&ts) {
        return Err(ServerProtocolError::invalid_frame(
            key,
            "must be an ISO-8601 timestamp",
        ));
    }
    Ok(ts)
}

fn parse_lifecycle(
    record: &Map<String, Value>,
    key: &str,
) -> Result<CommanderServerLifecycle, ServerProtocolError> {
    let raw = required_string(record, key, 32)?;
    CommanderServerLifecycle::from_str(&raw)
        .map_err(|msg| ServerProtocolError::invalid_frame(key, msg))
}

fn parse_transport(value: Option<&Value>) -> Result<CommanderServerTransport, ServerProtocolError> {
    let record = as_object(
        value
            .ok_or_else(|| ServerProtocolError::invalid_frame("transport", "must be an object"))?,
        "transport",
    )?;
    exact_keys(record, &["kind", "path"])?;
    let kind = required_string(record, "kind", 32)?;
    let path = required_string(record, "path", 4096)?;
    if path.contains('\0') {
        return Err(ServerProtocolError::invalid_frame(
            "transport.path",
            "must not contain NUL bytes",
        ));
    }
    match kind.as_str() {
        "named-pipe" => Ok(CommanderServerTransport::NamedPipe { path }),
        "unix-socket" => Ok(CommanderServerTransport::UnixSocket { path }),
        _ => Err(ServerProtocolError::invalid_frame(
            "transport.kind",
            "must be named-pipe or unix-socket",
        )),
    }
}

pub fn parse_server_lock_record(
    value: Value,
) -> Result<CommanderServerLockRecord, ServerProtocolError> {
    let record = as_object(&value, "lockRecord")?;
    exact_keys(
        record,
        &[
            "protocolVersion",
            "instanceId",
            "homeId",
            "pid",
            "startedAt",
            "lifecycle",
            "transport",
            "binaryVersion",
        ],
    )?;
    Ok(CommanderServerLockRecord {
        protocol_version: required_protocol_version(record)?,
        instance_id: required_id(record, "instanceId")?,
        home_id: required_home_id(record)?,
        pid: required_pid(record, "pid")?,
        started_at: required_timestamp(record, "startedAt")?,
        lifecycle: parse_lifecycle(record, "lifecycle")?,
        transport: parse_transport(record.get("transport"))?,
        binary_version: optional_string(record, "binaryVersion", 128)?,
    })
}

pub fn parse_server_metadata(value: Value) -> Result<CommanderServerMetadata, ServerProtocolError> {
    let record = as_object(&value, "metadata")?;
    exact_keys(
        record,
        &[
            "protocolVersion",
            "instanceId",
            "homeId",
            "homeDir",
            "pid",
            "startedAt",
            "lifecycle",
            "transport",
            "binaryVersion",
        ],
    )?;
    Ok(CommanderServerMetadata {
        protocol_version: required_protocol_version(record)?,
        instance_id: required_id(record, "instanceId")?,
        home_id: required_home_id(record)?,
        home_dir: required_string(record, "homeDir", 4096)?,
        pid: required_pid(record, "pid")?,
        started_at: required_timestamp(record, "startedAt")?,
        lifecycle: parse_lifecycle(record, "lifecycle")?,
        transport: parse_transport(record.get("transport"))?,
        binary_version: required_string(record, "binaryVersion", 128)?,
    })
}

pub fn parse_server_token_record(
    value: Value,
) -> Result<CommanderServerTokenRecord, ServerProtocolError> {
    let record = as_object(&value, "tokenRecord")?;
    exact_keys(
        record,
        &["protocolVersion", "instanceId", "token", "createdAt"],
    )?;
    let token = required_string(record, "token", COMMANDER_SERVER_TOKEN_HEX_LEN)?;
    if !is_valid_server_token(&token) {
        return Err(ServerProtocolError::invalid_frame(
            "token",
            "must be 64 hexadecimal characters",
        ));
    }
    Ok(CommanderServerTokenRecord {
        protocol_version: required_protocol_version(record)?,
        instance_id: required_id(record, "instanceId")?,
        token,
        created_at: required_timestamp(record, "createdAt")?,
    })
}

pub fn parse_server_status(value: Value) -> Result<CommanderServerStatus, ServerProtocolError> {
    let record = as_object(&value, "status")?;
    exact_keys(
        record,
        &[
            "protocolVersion",
            "instanceId",
            "homeId",
            "homeDir",
            "pid",
            "startedAt",
            "lifecycle",
            "transport",
            "binaryVersion",
            "activeConnections",
            "activeRequests",
            "activeSubscriptions",
            "uptimeMs",
        ],
    )?;
    Ok(CommanderServerStatus {
        protocol_version: required_protocol_version(record)?,
        instance_id: required_id(record, "instanceId")?,
        home_id: required_home_id(record)?,
        home_dir: required_string(record, "homeDir", 4096)?,
        pid: required_pid(record, "pid")?,
        started_at: required_timestamp(record, "startedAt")?,
        lifecycle: parse_lifecycle(record, "lifecycle")?,
        transport: parse_transport(record.get("transport"))?,
        binary_version: required_string(record, "binaryVersion", 128)?,
        active_connections: required_u64(record, "activeConnections", 0, MAX_SAFE_INTEGER)?,
        active_requests: required_u64(record, "activeRequests", 0, MAX_SAFE_INTEGER)?,
        active_subscriptions: required_u64(record, "activeSubscriptions", 0, MAX_SAFE_INTEGER)?,
        uptime_ms: required_u64(record, "uptimeMs", 0, MAX_SAFE_INTEGER)?,
    })
}

pub fn parse_server_request(value: Value) -> Result<CommanderServerRequest, ServerProtocolError> {
    let record = as_object(&value, "request")?;
    let req_type = required_string(record, "type", 64)?;

    match req_type.as_str() {
        "hello" => {
            exact_keys(
                record,
                &[
                    "type",
                    "protocolVersion",
                    "homeId",
                    "token",
                    "clientKind",
                    "clientVersion",
                    "clientPid",
                    "maxQueuedEvents",
                ],
            )?;
            let protocol_version = required_protocol_version(record)?;
            let home_id = required_home_id(record)?;
            let token = required_string(record, "token", COMMANDER_SERVER_TOKEN_HEX_LEN)?;
            if !is_valid_server_token(&token) {
                return Err(ServerProtocolError::invalid_frame(
                    "token",
                    "must be 64 hexadecimal characters",
                ));
            }
            let client_kind_raw = required_string(record, "clientKind", 32)?;
            let client_kind = CommanderServerClientKind::from_str(&client_kind_raw)
                .map_err(|msg| ServerProtocolError::invalid_frame("clientKind", msg))?;
            let max_queued_events = optional_u64(
                record,
                "maxQueuedEvents",
                1,
                COMMANDER_SERVER_MAX_QUEUED_EVENTS_LIMIT as u64,
            )?
            .map(|n| n as usize);
            Ok(CommanderServerRequest::Hello {
                protocol_version,
                home_id,
                token,
                client_kind,
                client_version: optional_string(record, "clientVersion", 128)?,
                client_pid: optional_pid(record, "clientPid")?,
                max_queued_events,
            })
        }
        "ping" => {
            exact_keys(record, &["type", "requestId"])?;
            Ok(CommanderServerRequest::Ping {
                request_id: required_id(record, "requestId")?,
            })
        }
        "status" => {
            exact_keys(record, &["type", "requestId"])?;
            Ok(CommanderServerRequest::Status {
                request_id: required_id(record, "requestId")?,
            })
        }
        "dispatch" => {
            exact_keys(record, &["type", "requestId", "command"])?;
            let request_id = required_id(record, "requestId")?;
            let raw_command = record.get("command").cloned().ok_or_else(|| {
                ServerProtocolError::invalid_frame("command", "must be an object")
            })?;
            let command = parse_commander_command(raw_command)
                .map_err(|err| ServerProtocolError::new(err.code, err.message))?;
            Ok(CommanderServerRequest::Dispatch {
                request_id,
                command: Box::new(command),
            })
        }
        "cancel" => {
            exact_keys(record, &["type", "requestId"])?;
            Ok(CommanderServerRequest::Cancel {
                request_id: required_id(record, "requestId")?,
            })
        }
        "subscribe" => {
            exact_keys(
                record,
                &["type", "requestId", "projectId", "taskId", "afterSequence"],
            )?;
            Ok(CommanderServerRequest::Subscribe {
                request_id: required_id(record, "requestId")?,
                project_id: optional_id(record, "projectId")?,
                task_id: optional_id(record, "taskId")?,
                after_sequence: optional_u64(record, "afterSequence", 0, MAX_SAFE_INTEGER)?,
            })
        }
        "unsubscribe" => {
            exact_keys(record, &["type", "requestId", "subscriptionId"])?;
            Ok(CommanderServerRequest::Unsubscribe {
                request_id: required_id(record, "requestId")?,
                subscription_id: required_id(record, "subscriptionId")?,
            })
        }
        "shutdown" => {
            exact_keys(record, &["type", "requestId", "ifIdle", "force"])?;
            Ok(CommanderServerRequest::Shutdown {
                request_id: required_id(record, "requestId")?,
                if_idle: optional_bool(record, "ifIdle")?,
                force: optional_bool(record, "force")?,
            })
        }
        _ => Err(ServerProtocolError::invalid_frame(
            "type",
            "is not a supported Commander server request",
        )),
    }
}

pub fn parse_server_reply(value: Value) -> Result<CommanderServerReply, ServerProtocolError> {
    let record = as_object(&value, "reply")?;
    let reply_type = required_string(record, "type", 64)?;

    match reply_type.as_str() {
        "hello.ok" => {
            exact_keys(
                record,
                &[
                    "type",
                    "protocolVersion",
                    "instanceId",
                    "homeId",
                    "homeDir",
                    "lifecycle",
                    "maxFrameBytes",
                    "maxQueuedEvents",
                    "serverVersion",
                ],
            )?;
            Ok(CommanderServerReply::HelloOk {
                protocol_version: required_protocol_version(record)?,
                instance_id: required_id(record, "instanceId")?,
                home_id: required_home_id(record)?,
                home_dir: required_string(record, "homeDir", 4096)?,
                lifecycle: parse_lifecycle(record, "lifecycle")?,
                max_frame_bytes: required_u64(
                    record,
                    "maxFrameBytes",
                    1,
                    COMMANDER_SERVER_MAX_FRAME_BYTES as u64,
                )? as usize,
                max_queued_events: required_u64(
                    record,
                    "maxQueuedEvents",
                    1,
                    COMMANDER_SERVER_MAX_QUEUED_EVENTS_LIMIT as u64,
                )? as usize,
                server_version: required_string(record, "serverVersion", 128)?,
            })
        }
        "pong" => {
            exact_keys(record, &["type", "requestId", "at"])?;
            Ok(CommanderServerReply::Pong {
                request_id: required_id(record, "requestId")?,
                at: required_timestamp(record, "at")?,
            })
        }
        "status.ok" => {
            exact_keys(record, &["type", "requestId", "status"])?;
            let request_id = required_id(record, "requestId")?;
            let raw_status = record
                .get("status")
                .cloned()
                .ok_or_else(|| ServerProtocolError::invalid_frame("status", "must be an object"))?;
            let status = parse_server_status(raw_status)?;
            Ok(CommanderServerReply::StatusOk {
                request_id,
                status: Box::new(status),
            })
        }
        "event" => {
            exact_keys(record, &["type", "requestId", "subscriptionId", "event"])?;
            let request_id = optional_id(record, "requestId")?;
            let subscription_id = optional_id(record, "subscriptionId")?;
            if request_id.is_none() && subscription_id.is_none() {
                return Err(ServerProtocolError::invalid_frame(
                    "event",
                    "must include requestId or subscriptionId",
                ));
            }
            let raw_event = record
                .get("event")
                .cloned()
                .ok_or_else(|| ServerProtocolError::invalid_frame("event", "must be an object"))?;
            let event: CommanderEvent = serde_json::from_value(raw_event).map_err(|err| {
                ServerProtocolError::invalid_frame("event", &format!("is invalid: {err}"))
            })?;
            if let Some(ref req_id) = request_id {
                if event.request_id() != req_id {
                    return Err(ServerProtocolError::invalid_frame(
                        "event.requestId",
                        "does not match reply requestId",
                    ));
                }
            }
            Ok(CommanderServerReply::Event {
                request_id,
                subscription_id,
                event: Box::new(event),
            })
        }
        "events.dropped" => {
            exact_keys(
                record,
                &[
                    "type",
                    "requestId",
                    "subscriptionId",
                    "droppedCount",
                    "lastEventSeq",
                    "reason",
                ],
            )?;
            let request_id = optional_id(record, "requestId")?;
            let subscription_id = optional_id(record, "subscriptionId")?;
            if request_id.is_none() && subscription_id.is_none() {
                return Err(ServerProtocolError::invalid_frame(
                    "events.dropped",
                    "must include requestId or subscriptionId",
                ));
            }
            Ok(CommanderServerReply::EventsDropped {
                request_id,
                subscription_id,
                dropped_count: required_u64(record, "droppedCount", 1, MAX_SAFE_INTEGER)?,
                last_event_seq: optional_u64(record, "lastEventSeq", 0, MAX_SAFE_INTEGER)?,
                reason: required_string(record, "reason", 256)?,
            })
        }
        "result" => {
            exact_keys(record, &["type", "requestId", "result"])?;
            let request_id = required_id(record, "requestId")?;
            let raw_result = record
                .get("result")
                .cloned()
                .ok_or_else(|| ServerProtocolError::invalid_frame("result", "must be an object"))?;
            let result: CommanderResult = serde_json::from_value(raw_result).map_err(|err| {
                ServerProtocolError::invalid_frame("result", &format!("is invalid: {err}"))
            })?;
            if result.request_id() != request_id {
                return Err(ServerProtocolError::invalid_frame(
                    "result.requestId",
                    "does not match reply requestId",
                ));
            }
            Ok(CommanderServerReply::Result {
                request_id,
                result: Box::new(result),
            })
        }
        "cancel.ok" => {
            exact_keys(record, &["type", "requestId", "accepted"])?;
            Ok(CommanderServerReply::CancelOk {
                request_id: required_id(record, "requestId")?,
                accepted: required_bool(record, "accepted")?,
            })
        }
        "subscribe.ok" => {
            exact_keys(record, &["type", "requestId", "subscriptionId"])?;
            Ok(CommanderServerReply::SubscribeOk {
                request_id: required_id(record, "requestId")?,
                subscription_id: required_id(record, "subscriptionId")?,
            })
        }
        "unsubscribe.ok" => {
            exact_keys(record, &["type", "requestId", "subscriptionId", "removed"])?;
            Ok(CommanderServerReply::UnsubscribeOk {
                request_id: required_id(record, "requestId")?,
                subscription_id: required_id(record, "subscriptionId")?,
                removed: required_bool(record, "removed")?,
            })
        }
        "shutdown.ok" => {
            exact_keys(record, &["type", "requestId", "accepted", "reason"])?;
            Ok(CommanderServerReply::ShutdownOk {
                request_id: required_id(record, "requestId")?,
                accepted: required_bool(record, "accepted")?,
                reason: optional_string(record, "reason", 128)?,
            })
        }
        "error" => {
            exact_keys(record, &["type", "requestId", "code", "message", "details"])?;
            Ok(CommanderServerReply::Error {
                request_id: optional_id(record, "requestId")?,
                code: required_string(record, "code", 128)?,
                message: required_string(record, "message", 10_000)?,
                details: record.get("details").cloned(),
            })
        }
        _ => Err(ServerProtocolError::invalid_frame(
            "type",
            "is not a supported Commander server reply",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const VALID_TOKEN: &str = "0123456789abcdefABCDEF0123456789abcdef0123456789abcdef0123456789";
    const VALID_HOME_ID: &str = "0123456789abcdef0123456789abcdef";
    const REQ_ID: &str = "1a2b3c4d-1234-4234-8234-123456789abc";

    #[test]
    fn validates_tokens_uuids_and_frame_limits() {
        assert!(is_valid_server_token(VALID_TOKEN));
        assert!(!is_valid_server_token("short"));
        assert!(!is_valid_server_token(&"g".repeat(64)));
        assert!(is_valid_home_id(VALID_HOME_ID));
        assert!(!is_valid_home_id("ABCDEF0123456789abcdef0123456789"));
        assert!(!is_valid_home_id("short"));

        assert!(is_uuid_v4(REQ_ID));
        assert!(!is_uuid_v4("1a2b3c4d-1234-1234-8234-123456789abc"));
        assert!(!is_uuid_v4("not-a-uuid"));

        assert!(validate_frame_size(1).is_ok());
        assert!(validate_frame_size(COMMANDER_SERVER_MAX_FRAME_BYTES).is_ok());
        assert!(validate_frame_size(0).is_err());
        assert!(validate_frame_size(COMMANDER_SERVER_MAX_FRAME_BYTES + 1).is_err());
    }

    #[test]
    fn roundtrips_lock_metadata_token_and_status_records() {
        let lock = json!({
            "protocolVersion": 1,
            "instanceId": "srv-1",
            "homeId": VALID_HOME_ID,
            "pid": 4242,
            "startedAt": "2026-12-21T12:00:00.000Z",
            "lifecycle": "on-demand",
            "transport": { "kind": "named-pipe", "path": "\\\\.\\pipe\\commander-home-1" },
            "binaryVersion": "0.1.0"
        });
        let parsed_lock = parse_server_lock_record(lock.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed_lock).unwrap(), lock);

        let meta = json!({
            "protocolVersion": 1,
            "instanceId": "srv-1",
            "homeId": VALID_HOME_ID,
            "homeDir": "C:\\Users\\demo\\.vibeinator",
            "pid": 4242,
            "startedAt": "2026-12-21T12:00:00.000Z",
            "lifecycle": "daemon",
            "transport": { "kind": "unix-socket", "path": "/tmp/commander.sock" },
            "binaryVersion": "0.1.0"
        });
        let parsed_meta = parse_server_metadata(meta.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed_meta).unwrap(), meta);

        let token_rec = json!({
            "protocolVersion": 1,
            "instanceId": "srv-1",
            "token": VALID_TOKEN,
            "createdAt": "2026-12-21T12:00:00.000Z"
        });
        let parsed_token = parse_server_token_record(token_rec.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed_token).unwrap(), token_rec);

        assert!(parse_server_token_record(json!({
            "protocolVersion": 1,
            "instanceId": "srv-1",
            "token": "deadbeef",
            "createdAt": "2026-12-21T12:00:00.000Z"
        }))
        .is_err());
    }

    #[test]
    fn roundtrips_all_server_requests_and_rejects_invalid_ones() {
        let requests = vec![
            json!({
                "type": "hello",
                "protocolVersion": 1,
                "homeId": VALID_HOME_ID,
                "token": VALID_TOKEN,
                "clientKind": "desktop",
                "clientVersion": "1.0.0",
                "clientPid": 1001,
                "maxQueuedEvents": 512
            }),
            json!({ "type": "ping", "requestId": REQ_ID }),
            json!({ "type": "status", "requestId": REQ_ID }),
            json!({
                "type": "dispatch",
                "requestId": REQ_ID,
                "command": { "type": "providers.list" }
            }),
            json!({ "type": "cancel", "requestId": REQ_ID }),
            json!({
                "type": "subscribe",
                "requestId": REQ_ID,
                "projectId": "p1",
                "afterSequence": 10
            }),
            json!({
                "type": "unsubscribe",
                "requestId": REQ_ID,
                "subscriptionId": "sub-1"
            }),
            json!({ "type": "shutdown", "requestId": REQ_ID, "ifIdle": true, "force": false }),
        ];

        for raw in requests {
            let parsed = parse_server_request(raw.clone()).unwrap();
            assert_eq!(serde_json::to_value(&parsed).unwrap(), raw);
        }

        assert!(parse_server_request(json!({
            "type": "dispatch",
            "requestId": REQ_ID,
            "stream": true,
            "command": { "type": "projects.list" }
        }))
        .is_err());

        assert!(parse_server_request(json!({
            "type": "hello",
            "protocolVersion": 2,
            "token": VALID_TOKEN,
            "clientKind": "cli"
        }))
        .is_err());

        assert!(parse_server_request(json!({
            "type": "hello",
            "protocolVersion": 1,
            "token": "not-64-hex",
            "clientKind": "cli"
        }))
        .is_err());
    }

    #[test]
    fn roundtrips_all_server_replies_and_enforces_request_id_matching() {
        let event = json!({
            "type": "turn.activity",
            "requestId": REQ_ID,
            "eventSeq": 1,
            "at": "2026-12-21T12:00:00.000Z",
            "projectId": "project-1",
            "taskId": "task-1",
            "turnId": "turn-1",
            "activity": "command",
            "state": "started"
        });
        let replies = vec![
            json!({
                "type": "hello.ok",
                "protocolVersion": 1,
                "instanceId": "srv-1",
                "homeId": VALID_HOME_ID,
                "homeDir": "C:\\Users\\demo\\.vibeinator",
                "lifecycle": "on-demand",
                "maxFrameBytes": COMMANDER_SERVER_MAX_FRAME_BYTES,
                "maxQueuedEvents": COMMANDER_SERVER_DEFAULT_MAX_QUEUED_EVENTS,
                "serverVersion": "0.1.0"
            }),
            json!({ "type": "pong", "requestId": REQ_ID, "at": "2026-12-21T12:00:00.000Z" }),
            json!({
                "type": "status.ok",
                "requestId": REQ_ID,
                "status": {
                    "protocolVersion": 1,
                    "instanceId": "srv-1",
                    "homeId": VALID_HOME_ID,
                    "homeDir": "C:\\Users\\demo\\.vibeinator",
                    "pid": 100,
                    "startedAt": "2026-12-21T12:00:00.000Z",
                    "lifecycle": "on-demand",
                    "transport": { "kind": "named-pipe", "path": "\\\\.\\pipe\\commander-1" },
                    "binaryVersion": "0.1.0",
                    "activeConnections": 1,
                    "activeRequests": 0,
                    "activeSubscriptions": 1,
                    "uptimeMs": 500
                }
            }),
            json!({ "type": "event", "requestId": REQ_ID, "event": event }),
            json!({
                "type": "events.dropped",
                "subscriptionId": "sub-1",
                "droppedCount": 4,
                "lastEventSeq": 99,
                "reason": "subscriber_queue_full"
            }),
            json!({
                "type": "result",
                "requestId": REQ_ID,
                "result": {
                    "ok": true,
                    "command": "projects.list",
                    "requestId": REQ_ID,
                    "value": { "projects": [] }
                }
            }),
            json!({ "type": "cancel.ok", "requestId": REQ_ID, "accepted": true }),
            json!({ "type": "subscribe.ok", "requestId": REQ_ID, "subscriptionId": "sub-1" }),
            json!({ "type": "unsubscribe.ok", "requestId": REQ_ID, "subscriptionId": "sub-1", "removed": true }),
            json!({ "type": "shutdown.ok", "requestId": REQ_ID, "accepted": true, "reason": "closing" }),
            json!({
                "type": "error",
                "requestId": REQ_ID,
                "code": "UNAUTHORIZED",
                "message": "bad token"
            }),
        ];

        assert_eq!(replies.len(), 11);
        for raw in replies {
            let parsed = parse_server_reply(raw.clone()).unwrap();
            assert_eq!(serde_json::to_value(&parsed).unwrap(), raw);
        }

        let mismatched_event = json!({
            "type": "event",
            "requestId": REQ_ID,
            "event": {
                "type": "turn.activity",
                "requestId": "1a2b3c4d-1234-4234-8234-123456789abd",
                "eventSeq": 1,
                "at": "2026-12-21T12:00:00.000Z",
                "projectId": "project-1",
                "taskId": "task-1",
                "turnId": "turn-1",
                "activity": "command",
                "state": "started"
            }
        });
        assert!(parse_server_reply(mismatched_event).is_err());

        let unknown_event = json!({
            "type": "event",
            "requestId": REQ_ID,
            "event": {
                "type": "summary.refresh",
                "requestId": REQ_ID,
                "eventSeq": 1,
                "at": "2026-12-21T12:00:00.000Z"
            }
        });
        assert!(parse_server_reply(unknown_event).is_err());

        let mismatched_result = json!({
            "type": "result",
            "requestId": REQ_ID,
            "result": {
                "ok": true,
                "command": "projects.list",
                "requestId": "other-id",
                "value": { "projects": [] }
            }
        });
        assert!(parse_server_reply(mismatched_result).is_err());
    }
}
