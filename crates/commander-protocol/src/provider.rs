use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::str::FromStr;

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

pub const PROVIDER_IDS: &[ProviderId] = &[
    ProviderId::Codex,
    ProviderId::Claude,
    ProviderId::Antigravity,
];

pub const PROVIDER_PERMISSION_PROFILES: &[ProviderPermissionProfile] = &[
    ProviderPermissionProfile::ReadOnly,
    ProviderPermissionProfile::Auto,
    ProviderPermissionProfile::WorkspaceWrite,
];

pub const PROVIDER_REASONING_EFFORTS: &[ProviderReasoningEffort] = &[
    ProviderReasoningEffort::Low,
    ProviderReasoningEffort::Medium,
    ProviderReasoningEffort::High,
    ProviderReasoningEffort::Xhigh,
    ProviderReasoningEffort::Max,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderId {
    Codex,
    Claude,
    Antigravity,
}

impl ProviderId {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
        }
    }
}

impl fmt::Display for ProviderId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ProviderId {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "codex" => Ok(Self::Codex),
            "claude" => Ok(Self::Claude),
            "antigravity" => Ok(Self::Antigravity),
            _ => Err("must be codex, claude, or antigravity"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderPermissionProfile {
    ReadOnly,
    /// Workspace write, with the provider's own reviewer deciding what needs the user.
    Auto,
    WorkspaceWrite,
}

impl ProviderPermissionProfile {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::Auto => "auto",
            Self::WorkspaceWrite => "workspace-write",
        }
    }
}

impl fmt::Display for ProviderPermissionProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ProviderPermissionProfile {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "read-only" => Ok(Self::ReadOnly),
            "auto" => Ok(Self::Auto),
            "workspace-write" => Ok(Self::WorkspaceWrite),
            _ => Err("must be one of read-only, auto, workspace-write"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderReasoningEffort {
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl ProviderReasoningEffort {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }
}

impl fmt::Display for ProviderReasoningEffort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ProviderReasoningEffort {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "low" => Ok(Self::Low),
            "medium" => Ok(Self::Medium),
            "high" => Ok(Self::High),
            "xhigh" => Ok(Self::Xhigh),
            "max" => Ok(Self::Max),
            _ => Err("must be low, medium, high, xhigh, or max"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderAuthenticationStatus {
    Authenticated,
    Unauthenticated,
    Unknown,
    Unsupported,
}

impl ProviderAuthenticationStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Authenticated => "authenticated",
            Self::Unauthenticated => "unauthenticated",
            Self::Unknown => "unknown",
            Self::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelAlias {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_models: Option<BTreeMap<ProviderReasoningEffort, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<ProviderReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub start: bool,
    pub resume: bool,
    pub stop: bool,
    pub usage: bool,
    pub full_access: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_aliases: Option<Vec<ProviderModelAlias>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_efforts: Option<Vec<ProviderReasoningEffort>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPstackStatus {
    pub installed: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderProbe {
    pub provider: ProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub authentication: ProviderAuthenticationStatus,
    pub models: Vec<String>,
    pub capabilities: ProviderCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pstack: Option<ProviderPstackStatus>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageWindow {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub provider: ProviderId,
    pub supported: bool,
    pub observed_at: String,
    pub windows: Vec<ProviderUsageWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageTotals {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
}

impl ProviderUsageTotals {
    pub const fn is_empty(&self) -> bool {
        self.input_tokens.is_none()
            && self.output_tokens.is_none()
            && self.cached_input_tokens.is_none()
            && self.thinking_tokens.is_none()
            && self.total_tokens.is_none()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderSubagentRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub enum ProviderSubagent {
    Started {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    Completed {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    Failed {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
    },
    Message {
        id: String,
        role: ProviderSubagentRole,
        text: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TextPartState {
    Started,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnStatus {
    Starting,
    Running,
    Completed,
    Failed,
    Cancelled,
    Uncertain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    Command,
    File,
    Search,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityState {
    Started,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalState {
    Required,
    Denied,
    Allowed,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnResultStatus {
    Success,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProviderEvent {
    Subagent {
        agent: ProviderSubagent,
    },
    #[serde(rename_all = "camelCase")]
    TextPart {
        part_id: String,
        state: TextPartState,
    },
    #[serde(rename_all = "camelCase")]
    TextDelta {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        part_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Session {
        session_id: String,
    },
    /// The model and effort the provider says it is using, which "Auto" leaves to it.
    #[serde(rename_all = "camelCase")]
    Route {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<ProviderReasoningEffort>,
    },
    Status {
        status: TurnStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Tool {
        kind: ActivityKind,
        state: ActivityState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    Approval {
        state: ApprovalState,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool: Option<String>,
    },
    Result {
        status: TurnResultStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<ProviderUsageTotals>,
    },
    Usage {
        usage: ProviderUsageTotals,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderRunOutcome {
    Completed,
    Failed,
    Cancelled,
    Uncertain,
}

impl ProviderRunOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Uncertain => "uncertain",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderRunEvidence {
    ProviderResult,
    ProcessExit,
    Signal,
    SpawnError,
    MissingTerminalRecord,
    ApprovalRequired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRunResult {
    pub provider: ProviderId,
    pub outcome: ProviderRunOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i64>,
    pub evidence: ProviderRunEvidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_exhausted: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub fn is_provider_id(value: &str) -> bool {
    ProviderId::from_str(value).is_ok()
}

pub fn is_provider_permission_profile(value: &str) -> bool {
    ProviderPermissionProfile::from_str(value).is_ok()
}

pub fn is_provider_reasoning_effort(value: &str) -> bool {
    ProviderReasoningEffort::from_str(value).is_ok()
}

pub fn is_provider_subagent_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn is_provider_model_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
}

pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn is_non_empty_bounded_str(value: Option<&Value>, max: usize) -> Option<&str> {
    let s = value?.as_str()?;
    let len = utf16_len(s);
    if len == 0 || len > max {
        return None;
    }
    Some(s)
}

fn as_safe_token_count(value: Option<&Value>) -> Option<u64> {
    let n = value?.as_u64()?;
    (n <= MAX_SAFE_INTEGER).then_some(n)
}

pub fn parse_usage_totals(value: &Value) -> Option<ProviderUsageTotals> {
    let obj = value.as_object()?;
    let mut usage = ProviderUsageTotals::default();
    let pick = |keys: &[&str]| -> Option<u64> {
        for key in keys {
            if let Some(v) = as_safe_token_count(obj.get(*key)) {
                return Some(v);
            }
        }
        None
    };

    usage.input_tokens = pick(&["inputTokens", "input_tokens"]);
    usage.output_tokens = pick(&["outputTokens", "output_tokens"]);
    usage.cached_input_tokens = pick(&[
        "cachedInputTokens",
        "cached_input_tokens",
        "cache_read_tokens",
    ]);
    usage.thinking_tokens = pick(&["thinkingTokens", "thinking_tokens"]);
    usage.total_tokens = pick(&["totalTokens", "total_tokens"]);

    (!usage.is_empty()).then_some(usage)
}

pub fn parse_provider_event(value: &Value) -> Option<ProviderEvent> {
    let obj = value.as_object()?;
    let event_type = obj.get("type")?.as_str()?;
    match event_type {
        "subagent" => {
            let agent = obj.get("agent")?.as_object()?;
            let id = agent.get("id")?.as_str()?;
            if !is_provider_subagent_id(id) {
                return None;
            }
            let state = agent.get("state")?.as_str()?;
            let name = match agent.get("name") {
                None => None,
                Some(raw) => Some(is_non_empty_bounded_str(Some(raw), 128)?.to_owned()),
            };
            let parsed = match state {
                "started" => ProviderSubagent::Started {
                    id: id.to_owned(),
                    name,
                },
                "completed" => ProviderSubagent::Completed {
                    id: id.to_owned(),
                    name,
                },
                "failed" => ProviderSubagent::Failed {
                    id: id.to_owned(),
                    name,
                },
                "message" => {
                    let role = match agent.get("role")?.as_str()? {
                        "user" => ProviderSubagentRole::User,
                        "assistant" => ProviderSubagentRole::Assistant,
                        _ => return None,
                    };
                    let text = is_non_empty_bounded_str(agent.get("text"), 4096)?.to_owned();
                    ProviderSubagent::Message {
                        id: id.to_owned(),
                        role,
                        text,
                    }
                }
                _ => return None,
            };
            Some(ProviderEvent::Subagent { agent: parsed })
        }
        "text_part" => {
            let part_id = is_non_empty_bounded_str(obj.get("partId"), 256)?.to_owned();
            let state = match obj.get("state")?.as_str()? {
                "started" => TextPartState::Started,
                "completed" => TextPartState::Completed,
                _ => return None,
            };
            Some(ProviderEvent::TextPart { part_id, state })
        }
        "text_delta" => {
            let text = obj.get("text")?.as_str()?.to_owned();
            let part_id = match obj.get("partId") {
                None => None,
                Some(raw) => Some(is_non_empty_bounded_str(Some(raw), 256)?.to_owned()),
            };
            Some(ProviderEvent::TextDelta { text, part_id })
        }
        "session" => {
            let session_id = is_non_empty_bounded_str(obj.get("sessionId"), 4096)?.to_owned();
            Some(ProviderEvent::Session { session_id })
        }
        "route" => Some(ProviderEvent::Route {
            model: match obj.get("model") {
                None => None,
                Some(v) => Some(v.as_str().filter(|m| is_provider_model_id(m))?.to_owned()),
            },
            reasoning_effort: match obj.get("reasoningEffort") {
                None => None,
                Some(v) => Some(v.as_str()?.parse().ok()?),
            },
        }),
        "status" => {
            let status = match obj.get("status")?.as_str()? {
                "starting" => TurnStatus::Starting,
                "running" => TurnStatus::Running,
                "completed" => TurnStatus::Completed,
                "failed" => TurnStatus::Failed,
                "cancelled" => TurnStatus::Cancelled,
                "uncertain" => TurnStatus::Uncertain,
                _ => return None,
            };
            let message = obj
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_owned);
            Some(ProviderEvent::Status { status, message })
        }
        "tool" => {
            let kind = match obj.get("kind")?.as_str()? {
                "command" => ActivityKind::Command,
                "file" => ActivityKind::File,
                "search" => ActivityKind::Search,
                "other" => ActivityKind::Other,
                _ => return None,
            };
            let state = match obj.get("state")?.as_str()? {
                "started" => ActivityState::Started,
                "completed" => ActivityState::Completed,
                "failed" => ActivityState::Failed,
                _ => return None,
            };
            let target = is_non_empty_bounded_str(obj.get("target"), 4096).map(str::to_owned);
            Some(ProviderEvent::Tool {
                kind,
                state,
                target,
            })
        }
        "approval" => {
            let state = match obj.get("state")?.as_str()? {
                "required" => ApprovalState::Required,
                "denied" => ApprovalState::Denied,
                _ => return None,
            };
            let message = is_non_empty_bounded_str(obj.get("message"), 4096)?.to_owned();
            let tool = is_non_empty_bounded_str(obj.get("tool"), 4096).map(str::to_owned);
            Some(ProviderEvent::Approval {
                state,
                message,
                tool,
            })
        }
        "result" => {
            let status = match obj.get("status")?.as_str()? {
                "success" => TurnResultStatus::Success,
                "error" => TurnResultStatus::Error,
                _ => return None,
            };
            let usage = obj.get("usage").and_then(parse_usage_totals);
            Some(ProviderEvent::Result { status, usage })
        }
        "usage" => {
            let usage = obj.get("usage").and_then(parse_usage_totals)?;
            Some(ProviderEvent::Usage { usage })
        }
        _ => None,
    }
}

pub fn is_provider_event(value: &Value) -> bool {
    parse_provider_event(value).is_some()
}

fn is_provider_model_alias_value(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    let Some(id) = obj.get("id").and_then(Value::as_str) else {
        return false;
    };
    if !is_provider_model_id(id) || is_non_empty_bounded_str(obj.get("label"), 128).is_none() {
        return false;
    }
    let effort_models = obj.get("effortModels");
    if let Some(raw_efforts) = effort_models {
        let Some(map) = raw_efforts.as_object() else {
            return false;
        };
        if !map.iter().all(|(effort, model)| {
            is_provider_reasoning_effort(effort) && model.as_str().is_some_and(is_provider_model_id)
        }) {
            return false;
        }
    }
    match obj.get("defaultEffort") {
        None => true,
        Some(raw) => {
            let Some(effort) = raw.as_str() else {
                return false;
            };
            is_provider_reasoning_effort(effort)
                && effort_models
                    .and_then(Value::as_object)
                    .and_then(|map| map.get(effort))
                    .and_then(Value::as_str)
                    .is_some()
        }
    }
}

pub fn is_provider_probe(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj
        .get("provider")
        .and_then(Value::as_str)
        .is_none_or(|p| !is_provider_id(p))
    {
        return false;
    }
    let Some(caps) = obj.get("capabilities").and_then(Value::as_object) else {
        return false;
    };
    if !obj.get("installed").is_some_and(Value::is_boolean) {
        return false;
    }
    if let Some(exec) = obj.get("executable") {
        if is_non_empty_bounded_str(Some(exec), 4096).is_none() {
            return false;
        }
    }
    if let Some(ver) = obj.get("version") {
        if is_non_empty_bounded_str(Some(ver), 4096).is_none() {
            return false;
        }
    }
    if !matches!(
        obj.get("authentication").and_then(Value::as_str),
        Some("authenticated" | "unauthenticated" | "unknown" | "unsupported")
    ) {
        return false;
    }
    let Some(models) = obj.get("models").and_then(Value::as_array) else {
        return false;
    };
    if !models
        .iter()
        .all(|m| is_non_empty_bounded_str(Some(m), 4096).is_some())
    {
        return false;
    }
    if caps.get("start").and_then(Value::as_bool) != Some(true)
        || !caps.get("resume").is_some_and(Value::is_boolean)
        || caps.get("stop").and_then(Value::as_bool) != Some(true)
        || !caps.get("usage").is_some_and(Value::is_boolean)
        || !caps.get("fullAccess").is_some_and(Value::is_boolean)
    {
        return false;
    }
    if let Some(aliases) = caps.get("modelAliases") {
        let Some(arr) = aliases.as_array() else {
            return false;
        };
        if !arr.iter().all(is_provider_model_alias_value) {
            return false;
        }
    }
    if let Some(efforts) = caps.get("reasoningEfforts") {
        let Some(arr) = efforts.as_array() else {
            return false;
        };
        if !arr
            .iter()
            .all(|e| e.as_str().is_some_and(is_provider_reasoning_effort))
        {
            return false;
        }
    }
    true
}

pub fn is_iso8601_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 10 {
        return false;
    }
    let parse_digits = |slice: &[u8]| -> Option<u32> {
        if slice.is_empty() || !slice.iter().all(u8::is_ascii_digit) {
            return None;
        }
        std::str::from_utf8(slice).ok()?.parse::<u32>().ok()
    };
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let Some(year) = parse_digits(&bytes[0..4]) else {
        return false;
    };
    let Some(month) = parse_digits(&bytes[5..7]) else {
        return false;
    };
    let Some(day) = parse_digits(&bytes[8..10]) else {
        return false;
    };
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    if day == 0 || day > max_day {
        return false;
    }
    if bytes.len() == 10 {
        return true;
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return false;
    }
    let rest = &bytes[11..];
    if rest.len() < 5 || rest[2] != b':' {
        return false;
    }
    let Some(hour) = parse_digits(&rest[0..2]) else {
        return false;
    };
    let Some(minute) = parse_digits(&rest[3..5]) else {
        return false;
    };
    if hour > 23 || minute > 59 {
        return false;
    }
    let mut idx = 5;
    if idx < rest.len() && rest[idx] == b':' {
        if idx + 3 > rest.len() {
            return false;
        }
        let Some(second) = parse_digits(&rest[idx + 1..idx + 3]) else {
            return false;
        };
        if second > 59 {
            return false;
        }
        idx += 3;
        if idx < rest.len() && rest[idx] == b'.' {
            idx += 1;
            let frac_start = idx;
            while idx < rest.len() && rest[idx].is_ascii_digit() {
                idx += 1;
            }
            if idx == frac_start {
                return false;
            }
        }
    }
    if idx == rest.len() {
        return true;
    }
    match rest[idx] {
        b'Z' | b'z' => idx + 1 == rest.len(),
        b'+' | b'-' => {
            let tz = &rest[idx + 1..];
            if tz.len() == 5 && tz[2] == b':' {
                let Some(tzh) = parse_digits(&tz[0..2]) else {
                    return false;
                };
                let Some(tzm) = parse_digits(&tz[3..5]) else {
                    return false;
                };
                tzh <= 23 && tzm <= 59
            } else if tz.len() == 4 {
                let Some(tzh) = parse_digits(&tz[0..2]) else {
                    return false;
                };
                let Some(tzm) = parse_digits(&tz[2..4]) else {
                    return false;
                };
                tzh <= 23 && tzm <= 59
            } else {
                false
            }
        }
        _ => false,
    }
}

pub fn is_provider_usage(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj
        .get("provider")
        .and_then(Value::as_str)
        .is_none_or(|p| !is_provider_id(p))
    {
        return false;
    }
    let Some(observed_at) = is_non_empty_bounded_str(obj.get("observedAt"), 4096) else {
        return false;
    };
    if !is_iso8601_timestamp(observed_at) {
        return false;
    }
    if !obj.get("supported").is_some_and(Value::is_boolean) {
        return false;
    }
    let Some(windows) = obj.get("windows").and_then(Value::as_array) else {
        return false;
    };
    if windows.len() > 100 {
        return false;
    }
    for window in windows {
        let Some(w) = window.as_object() else {
            return false;
        };
        if is_non_empty_bounded_str(w.get("label"), 120).is_none() {
            return false;
        }
        let used_percent = w.get("usedPercent");
        let remaining = w.get("remaining");
        if used_percent.is_none() && remaining.is_none() {
            return false;
        }
        if let Some(raw) = remaining {
            let Some(n) = raw.as_f64() else {
                return false;
            };
            if !n.is_finite() || n < 0.0 {
                return false;
            }
        }
        if let Some(raw) = w.get("limit") {
            let Some(n) = raw.as_f64() else {
                return false;
            };
            if !n.is_finite() || n <= 0.0 {
                return false;
            }
        }
        if let Some(raw) = used_percent {
            let Some(n) = raw.as_f64() else {
                return false;
            };
            if !n.is_finite() || !(0.0..=100.0).contains(&n) {
                return false;
            }
        }
        if let Some(raw) = w.get("resetsAt") {
            let Some(ts) = is_non_empty_bounded_str(Some(raw), 4096) else {
                return false;
            };
            if !is_iso8601_timestamp(ts) {
                return false;
            }
        }
    }
    if let Some(msg) = obj.get("message") {
        if is_non_empty_bounded_str(Some(msg), 4096).is_none() {
            return false;
        }
    }
    true
}

pub fn is_provider_run_result(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj
        .get("provider")
        .and_then(Value::as_str)
        .is_none_or(|p| !is_provider_id(p))
    {
        return false;
    }
    let Some(outcome) = obj.get("outcome").and_then(Value::as_str) else {
        return false;
    };
    let Some(evidence) = obj.get("evidence").and_then(Value::as_str) else {
        return false;
    };
    if !matches!(outcome, "completed" | "failed" | "cancelled" | "uncertain")
        || !matches!(
            evidence,
            "provider_result"
                | "process_exit"
                | "signal"
                | "spawn_error"
                | "missing_terminal_record"
                | "approval_required"
        )
    {
        return false;
    }
    if let Some(session_id) = obj.get("sessionId") {
        if is_non_empty_bounded_str(Some(session_id), 4096).is_none() {
            return false;
        }
    }
    let exit_code = match obj.get("exitCode") {
        None => None,
        Some(raw) => {
            let Some(code) = raw.as_i64() else {
                return false;
            };
            if code.unsigned_abs() > MAX_SAFE_INTEGER {
                return false;
            }
            Some(code)
        }
    };
    let quota_exhausted = match obj.get("quotaExhausted") {
        None => None,
        Some(raw) => {
            let Some(flag) = raw.as_bool() else {
                return false;
            };
            Some(flag)
        }
    };
    if let Some(msg) = obj.get("message") {
        if is_non_empty_bounded_str(Some(msg), 4096).is_none() {
            return false;
        }
    }
    if quota_exhausted == Some(true) && (outcome != "failed" || evidence != "provider_result") {
        return false;
    }
    match outcome {
        "completed" => evidence == "provider_result" && exit_code == Some(0),
        "failed" => matches!(
            evidence,
            "provider_result" | "spawn_error" | "approval_required"
        ),
        "cancelled" => evidence == "signal",
        "uncertain" => !matches!(
            evidence,
            "provider_result" | "spawn_error" | "approval_required"
        ),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn projects_bounded_subagent_and_strips_extra_fields() {
        let parsed = parse_provider_event(&json!({
            "type": "subagent",
            "agent": {
                "id": "toolu_123",
                "state": "started",
                "name": "Explore",
                "access_token": "private",
                "text": "ignored"
            }
        }))
        .expect("valid subagent event");

        assert_eq!(
            serde_json::to_value(&parsed).unwrap(),
            json!({
                "type": "subagent",
                "agent": { "id": "toolu_123", "state": "started", "name": "Explore" }
            })
        );

        assert!(parse_provider_event(&json!({
            "type": "subagent",
            "agent": { "id": "../escape", "state": "started", "name": "Explore" }
        }))
        .is_none());
        assert!(parse_provider_event(&json!({
            "type": "subagent",
            "agent": { "id": "toolu_123", "state": "message", "text": "missing role" }
        }))
        .is_none());
        assert!(parse_provider_event(&json!({
            "type": "subagent",
            "agent": { "id": "toolu_123", "state": "message", "role": "user", "text": "x".repeat(4097) }
        }))
        .is_none());
        assert!(parse_provider_event(&json!({
            "type": "subagent",
            "agent": { "id": "toolu_123", "state": "unknown" }
        }))
        .is_none());
    }

    #[test]
    fn validates_provider_probe_and_model_aliases() {
        let valid = json!({
            "provider": "antigravity",
            "executable": "agy",
            "installed": true,
            "version": "1.5.22",
            "authentication": "authenticated",
            "models": ["gemini-4-neon-high"],
            "capabilities": {
                "start": true,
                "resume": true,
                "stop": true,
                "usage": true,
                "fullAccess": true,
                "modelAliases": [{
                    "id": "opus",
                    "label": "Opus",
                    "effortModels": { "high": "claude-opus-4-6" },
                    "defaultEffort": "high"
                }],
                "reasoningEfforts": ["low", "high", "max"]
            }
        });
        assert!(is_provider_probe(&valid));
        let roundtrip: ProviderProbe = serde_json::from_value(valid.clone()).unwrap();
        assert_eq!(serde_json::to_value(&roundtrip).unwrap(), valid);

        let bad_alias = json!({
            "provider": "claude",
            "installed": true,
            "authentication": "authenticated",
            "models": [],
            "capabilities": {
                "start": true,
                "resume": true,
                "stop": true,
                "usage": true,
                "fullAccess": false,
                "modelAliases": [{ "id": "--unsafe", "label": "Model" }]
            }
        });
        assert!(!is_provider_probe(&bad_alias));

        let bad_provider = json!({
            "provider": "pi",
            "installed": true,
            "authentication": "unknown",
            "models": [],
            "capabilities": { "start": true, "resume": false, "stop": true, "usage": false, "fullAccess": false }
        });
        assert!(!is_provider_probe(&bad_provider));
    }

    #[test]
    fn sanitizes_tool_result_and_usage_events() {
        assert!(is_provider_event(
            &json!({ "type": "tool", "kind": "command", "state": "started" })
        ));

        let result = parse_provider_event(&json!({
            "type": "result",
            "status": "success",
            "usage": { "input_tokens": 12, "output_tokens": 3, "access_token": "must not survive" }
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            json!({
                "type": "result",
                "status": "success",
                "usage": { "inputTokens": 12, "outputTokens": 3 }
            })
        );

        assert!(parse_provider_event(&json!({
            "type": "auth_exchange",
            "access_token": "must not survive"
        }))
        .is_none());

        let usage = parse_provider_event(&json!({
            "type": "usage",
            "usage": { "cache_read_tokens": 9 }
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&usage).unwrap(),
            json!({
                "type": "usage",
                "usage": { "cachedInputTokens": 9 }
            })
        );

        assert!(is_provider_usage(&json!({
            "provider": "antigravity",
            "supported": true,
            "observedAt": "2026-12-21T12:00:00.000Z",
            "windows": [{ "label": "daily", "usedPercent": 70 }]
        })));
        assert!(!is_provider_usage(&json!({
            "provider": "antigravity",
            "supported": true,
            "observedAt": "2026-12-21T12:00:00.000Z",
            "windows": [{ "label": "daily", "usedPercent": 101 }]
        })));
    }

    #[test]
    fn enforces_run_result_evidence_and_quota_invariants() {
        assert!(!is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "completed",
            "evidence": "process_exit",
            "exitCode": 0
        })));
        assert!(!is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "completed",
            "evidence": "provider_result"
        })));
        assert!(!is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "completed",
            "evidence": "provider_result",
            "exitCode": 2
        })));
        assert!(is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "completed",
            "evidence": "provider_result",
            "exitCode": 0
        })));
        assert!(is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "failed",
            "evidence": "provider_result",
            "quotaExhausted": true
        })));
        assert!(!is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "uncertain",
            "evidence": "process_exit",
            "quotaExhausted": true
        })));
        assert!(!is_provider_run_result(&json!({
            "provider": "codex",
            "outcome": "failed",
            "evidence": "provider_result",
            "quotaExhausted": "yes"
        })));
    }
}
