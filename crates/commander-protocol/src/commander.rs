use crate::provider::{
    is_provider_model_id, utf16_len, ActivityKind, ActivityState, ApprovalState,
    ProviderAuthenticationStatus, ProviderCapabilities, ProviderId, ProviderPermissionProfile,
    ProviderPstackStatus, ProviderReasoningEffort, ProviderRunOutcome, ProviderSubagent,
    ProviderSubagentRole, ProviderUsageTotals, TextPartState, TurnResultStatus, TurnStatus,
    MAX_SAFE_INTEGER,
};
use serde::de::{self, Deserializer, MapAccess, Visitor};
use serde::ser::{SerializeMap, Serializer};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fmt;
use std::str::FromStr;

pub type CommanderProvider = ProviderId;
pub type CommanderPermissionProfile = ProviderPermissionProfile;
pub type CommanderTurnOutcome = ProviderRunOutcome;

pub const DESKTOP_COMMAND_TYPES: &[&str] = &[
    "projects.list",
    "projects.create",
    "projects.get",
    "projects.delete",
    "projects.doctor",
    "projects.inspect",
    "projects.clone",
    "projects.update",
    "projects.issues",
    "projects.repositories",
    "tasks.list",
    "tasks.create",
    "tasks.get",
    "tasks.archive",
    "tasks.delete",
    "tasks.overview",
    "tasks.diff",
    "tasks.update",
    "tasks.worktree.create",
    "tasks.worktree.status",
    "tasks.worktree.remove",
    "history.get",
    "history.search",
    "events.get",
    "summaries.get",
    "summaries.refresh",
    "handoffs.prepare",
    "recall.prepare",
    "providers.list",
    "providers.probe",
    "providers.configure",
    "providers.usage",
    "turns.start",
    "turns.continue",
    "turns.resume",
    "turns.handoff",
    "turns.stop",
    "turns.reconcile",
    "approvals.list",
    "approvals.answer",
    "workflows.plan",
    "workflows.implement",
    "workflows.verify",
    "workflows.synthesize",
    "panels.run",
    "panels.get",
    "panels.list",
    "artifacts.list",
    "decisions.get",
];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct CommanderInputError {
    pub code: &'static str,
    pub message: String,
}

impl CommanderInputError {
    pub fn new(field: &str, expectation: &str) -> Self {
        Self {
            code: "INVALID_COMMAND",
            message: format!("{field} {expectation}"),
        }
    }

    pub fn message(message: impl Into<String>) -> Self {
        Self {
            code: "INVALID_COMMAND",
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderTaskStatus {
    Open,
    Active,
    Paused,
    Blocked,
    Completed,
}

impl CommanderTaskStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Blocked => "blocked",
            Self::Completed => "completed",
        }
    }
}

impl FromStr for CommanderTaskStatus {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "open" => Ok(Self::Open),
            "active" => Ok(Self::Active),
            "paused" => Ok(Self::Paused),
            "blocked" => Ok(Self::Blocked),
            "completed" => Ok(Self::Completed),
            _ => Err("must be one of open, active, paused, blocked, completed"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderTaskKind {
    Standard,
    Seat,
}

impl CommanderTaskKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::Seat => "seat",
        }
    }
}

impl FromStr for CommanderTaskKind {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "standard" => Ok(Self::Standard),
            "seat" => Ok(Self::Seat),
            _ => Err("must be one of standard, seat"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderWorkflowKind {
    Feature,
    Bug,
}

impl FromStr for CommanderWorkflowKind {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "feature" => Ok(Self::Feature),
            "bug" => Ok(Self::Bug),
            _ => Err("must be feature or bug"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderWorkflowPhase {
    Planning,
    Compare,
    Implementing,
    Implemented,
    Verifying,
    Reviewed,
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum CommanderWorkflowTier {
    One = 1,
    Two = 2,
    Three = 3,
    Four = 4,
}

impl CommanderWorkflowTier {
    pub const fn as_u8(self) -> u8 {
        self as u8
    }
}

impl TryFrom<u8> for CommanderWorkflowTier {
    type Error = &'static str;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::One),
            2 => Ok(Self::Two),
            3 => Ok(Self::Three),
            4 => Ok(Self::Four),
            _ => Err("must be an integer from 1 to 4"),
        }
    }
}

impl Serialize for CommanderWorkflowTier {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(self.as_u8())
    }
}

impl<'de> Deserialize<'de> for CommanderWorkflowTier {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = u8::deserialize(deserializer)?;
        Self::try_from(value).map_err(de::Error::custom)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderRoute {
    pub provider: CommanderProvider,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderPlan {
    pub provider: CommanderProvider,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub task_id: String,
    pub turn_id: Option<String>,
    pub text: String,
    pub outcome: String,
    /// Why a plan failed.
    pub reason: Option<String>,
    pub can_resume: bool,
    pub total_tokens: Option<u64>,
    pub cached_input_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitHubIssueRef {
    pub repo: String,
    pub number: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderMessageIssue {
    pub repo: String,
    pub number: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderWorkflow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_issue: Option<GitHubIssueRef>,
    pub kind: CommanderWorkflowKind,
    pub tier: CommanderWorkflowTier,
    pub pstack: bool,
    pub phase: CommanderWorkflowPhase,
    pub plans: Vec<CommanderPlan>,
    pub selected_turn_id: Option<String>,
    pub active_task_id: String,
    pub checkpoint: String,
    pub routes: Vec<CommanderRoute>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderFinishVerdict {
    Met,
    NotMet,
    Inconclusive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderArtifactKind {
    Screenshot,
    Video,
    Trace,
    DecisionLog,
    PrLink,
    File,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderSummaryScopeKind {
    Project,
    Task,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderSummaryScope {
    pub kind: CommanderSummaryScopeKind,
    pub id: String,
}

impl CommanderSummaryScope {
    pub fn project(id: impl Into<String>) -> Self {
        Self {
            kind: CommanderSummaryScopeKind::Project,
            id: id.into(),
        }
    }

    pub fn task(id: impl Into<String>) -> Self {
        Self {
            kind: CommanderSummaryScopeKind::Task,
            id: id.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderReconciliationResolution {
    NotDelivered,
    Delivered,
    Completed,
    Failed,
    Cancelled,
}

impl FromStr for CommanderReconciliationResolution {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "not-delivered" => Ok(Self::NotDelivered),
            "delivered" => Ok(Self::Delivered),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "cancelled" => Ok(Self::Cancelled),
            _ => Err("is not supported"),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderRecallScope {
    Task,
    Project,
}

fn deserialize_nullable_field<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

fn deserialize_true<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    if bool::deserialize(deserializer)? {
        Ok(true)
    } else {
        Err(de::Error::custom("must be true"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum CommanderCommand {
    #[serde(rename = "help", rename_all = "camelCase")]
    Help {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        topic: Option<String>,
    },
    #[serde(rename = "projects.list")]
    ProjectsList,
    #[serde(rename = "projects.create", rename_all = "camelCase")]
    ProjectsCreate {
        #[serde(default)]
        pstack_enabled: bool,
        root_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        objective: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        github_repo: Option<String>,
    },
    #[serde(rename = "projects.get", rename_all = "camelCase")]
    ProjectsGet { project_id: String },
    #[serde(rename = "projects.delete", rename_all = "camelCase")]
    ProjectsDelete { project_id: String },
    #[serde(rename = "projects.doctor", rename_all = "camelCase")]
    ProjectsDoctor { project_id: String },
    #[serde(rename = "projects.update", rename_all = "camelCase")]
    ProjectsUpdate {
        project_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        objective: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        github_repo: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        root_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pstack_enabled: Option<bool>,
    },
    #[serde(rename = "projects.issues", rename_all = "camelCase")]
    ProjectsIssues { project_id: String },
    #[serde(rename = "projects.inspect", rename_all = "camelCase")]
    ProjectsInspect { root_path: String },
    #[serde(rename = "projects.clone", rename_all = "camelCase")]
    ProjectsClone {
        github_repo: String,
        root_path: String,
    },
    #[serde(rename = "projects.repositories")]
    ProjectsRepositories,
    #[serde(rename = "tasks.list", rename_all = "camelCase")]
    TasksList {
        project_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<CommanderTaskStatus>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        archived: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unread_only: Option<bool>,
    },
    #[serde(rename = "tasks.create", rename_all = "camelCase")]
    TasksCreate {
        project_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        objective: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        finish_condition: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_profile: Option<CommanderPermissionProfile>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned_instruction: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_nullable_field"
        )]
        pinned_path: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<CommanderTaskKind>,
    },
    #[serde(rename = "tasks.get", rename_all = "camelCase")]
    TasksGet { task_id: String },
    #[serde(rename = "tasks.archive", rename_all = "camelCase")]
    TasksArchive { task_id: String, archived: bool },
    #[serde(rename = "tasks.delete", rename_all = "camelCase")]
    TasksDelete { task_id: String },
    #[serde(rename = "tasks.usage", rename_all = "camelCase")]
    TasksUsage { task_id: String },
    #[serde(rename = "tasks.overview", rename_all = "camelCase")]
    TasksOverview { task_id: String },
    #[serde(rename = "tasks.diff", rename_all = "camelCase")]
    TasksDiff { task_id: String, path: String },
    #[serde(rename = "tasks.update", rename_all = "camelCase")]
    TasksUpdate {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        objective: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        finish_condition: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status: Option<CommanderTaskStatus>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        permission_profile: Option<CommanderPermissionProfile>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned_instruction: Option<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_nullable_field"
        )]
        pinned_path: Option<Option<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        unread: Option<bool>,
    },
    #[serde(rename = "tasks.worktree.create", rename_all = "camelCase")]
    TasksWorktreeCreate {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
    },
    #[serde(rename = "tasks.worktree.status", rename_all = "camelCase")]
    TasksWorktreeStatus { task_id: String },
    #[serde(rename = "tasks.worktree.remove", rename_all = "camelCase")]
    TasksWorktreeRemove {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dry_run: Option<bool>,
    },
    #[serde(rename = "history.get", rename_all = "camelCase")]
    HistoryGet {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_ordinal: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    #[serde(rename = "history.search", rename_all = "camelCase")]
    HistorySearch {
        project_id: String,
        query: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    #[serde(rename = "events.get", rename_all = "camelCase")]
    EventsGet {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_sequence: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
    },
    #[serde(rename = "summaries.get", rename_all = "camelCase")]
    SummariesGet { scope: CommanderSummaryScope },
    #[serde(rename = "summaries.refresh", rename_all = "camelCase")]
    SummariesRefresh { scope: CommanderSummaryScope },
    #[serde(rename = "handoffs.prepare", rename_all = "camelCase")]
    HandoffsPrepare {
        task_id: String,
        current_request: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_chars: Option<u32>,
    },
    #[serde(rename = "recall.prepare", rename_all = "camelCase")]
    RecallPrepare {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        scope: Option<CommanderRecallScope>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        days: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_chars: Option<u32>,
    },
    #[serde(rename = "providers.list")]
    ProvidersList,
    #[serde(rename = "providers.probe", rename_all = "camelCase")]
    ProvidersProbe { provider: CommanderProvider },
    #[serde(rename = "providers.configure", rename_all = "camelCase")]
    ProvidersConfigure {
        provider: CommanderProvider,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "deserialize_nullable_field"
        )]
        executable: Option<Option<String>>,
    },
    #[serde(rename = "providers.usage", rename_all = "camelCase")]
    ProvidersUsage {
        provider: CommanderProvider,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refresh: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cache_only: Option<bool>,
    },
    #[serde(rename = "turns.start", rename_all = "camelCase")]
    TurnsStart {
        task_id: String,
        provider: CommanderProvider,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<ProviderReasoningEffort>,
        prompt: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        github_issue: Option<CommanderMessageIssue>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recall_handoff_id: Option<String>,
    },
    #[serde(rename = "turns.continue", rename_all = "camelCase")]
    TurnsContinue {
        task_id: String,
        provider: CommanderProvider,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<ProviderReasoningEffort>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recall_handoff_id: Option<String>,
    },
    #[serde(rename = "turns.resume", rename_all = "camelCase")]
    TurnsResume {
        task_id: String,
        source_turn_id: String,
        provider: CommanderProvider,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<ProviderReasoningEffort>,
        prompt: String,
    },
    #[serde(rename = "turns.handoff", rename_all = "camelCase")]
    TurnsHandoff {
        source_turn_id: String,
        provider: CommanderProvider,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<ProviderReasoningEffort>,
        prompt: String,
    },
    #[serde(rename = "turns.stop", rename_all = "camelCase")]
    TurnsStop { turn_id: String },
    #[serde(rename = "turns.reconcile", rename_all = "camelCase")]
    TurnsReconcile {
        turn_id: String,
        resolution: CommanderReconciliationResolution,
        evidence: String,
    },
    #[serde(rename = "approvals.list", rename_all = "camelCase")]
    ApprovalsList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task_id: Option<String>,
    },
    #[serde(rename = "approvals.answer", rename_all = "camelCase")]
    ApprovalsAnswer {
        approval_id: String,
        answer: CommanderApprovalAnswer,
    },
    #[serde(rename = "panels.run", rename_all = "camelCase")]
    PanelsRun {
        project_id: String,
        prompt: String,
        providers: Vec<CommanderProvider>,
        judge_provider: CommanderProvider,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        judge_model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        use_worktrees: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        base_branch: Option<String>,
    },
    #[serde(rename = "workflows.plan", rename_all = "camelCase")]
    WorkflowsPlan {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        github_issue: Option<GitHubIssueRef>,
        project_id: String,
        title: String,
        objective: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        display_prompt: Option<String>,
        kind: CommanderWorkflowKind,
        tier: CommanderWorkflowTier,
        planners: Vec<CommanderRoute>,
        pstack: bool,
        use_worktrees: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pinned_instruction: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        finish_condition: Option<String>,
    },
    #[serde(rename = "workflows.implement", rename_all = "camelCase")]
    WorkflowsImplement {
        task_id: String,
        plan_turn_id: String,
        implementer: CommanderRoute,
        #[serde(deserialize_with = "deserialize_true")]
        allow_workspace_write: bool,
        fallbacks: Vec<CommanderRoute>,
    },
    #[serde(rename = "workflows.verify", rename_all = "camelCase")]
    WorkflowsVerify {
        task_id: String,
        verifier: CommanderRoute,
    },
    #[serde(rename = "workflows.synthesize", rename_all = "camelCase")]
    WorkflowsSynthesize {
        task_id: String,
        judge: CommanderRoute,
    },
    #[serde(rename = "panels.get", rename_all = "camelCase")]
    PanelsGet { panel_id: String },
    #[serde(rename = "panels.list", rename_all = "camelCase")]
    PanelsList { project_id: String },
    #[serde(rename = "artifacts.list", rename_all = "camelCase")]
    ArtifactsList {
        task_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
    },
    #[serde(rename = "decisions.get", rename_all = "camelCase")]
    DecisionsGet { task_id: String },
}

impl CommanderCommand {
    pub const fn command_type(&self) -> &'static str {
        match self {
            Self::Help { .. } => "help",
            Self::ProjectsList => "projects.list",
            Self::ProjectsCreate { .. } => "projects.create",
            Self::ProjectsGet { .. } => "projects.get",
            Self::ProjectsDelete { .. } => "projects.delete",
            Self::ProjectsDoctor { .. } => "projects.doctor",
            Self::ProjectsUpdate { .. } => "projects.update",
            Self::ProjectsIssues { .. } => "projects.issues",
            Self::ProjectsRepositories => "projects.repositories",
            Self::ProjectsInspect { .. } => "projects.inspect",
            Self::ProjectsClone { .. } => "projects.clone",
            Self::TasksList { .. } => "tasks.list",
            Self::TasksCreate { .. } => "tasks.create",
            Self::TasksGet { .. } => "tasks.get",
            Self::TasksArchive { .. } => "tasks.archive",
            Self::TasksDelete { .. } => "tasks.delete",
            Self::TasksUsage { .. } => "tasks.usage",
            Self::TasksOverview { .. } => "tasks.overview",
            Self::TasksDiff { .. } => "tasks.diff",
            Self::TasksUpdate { .. } => "tasks.update",
            Self::TasksWorktreeCreate { .. } => "tasks.worktree.create",
            Self::TasksWorktreeStatus { .. } => "tasks.worktree.status",
            Self::TasksWorktreeRemove { .. } => "tasks.worktree.remove",
            Self::HistoryGet { .. } => "history.get",
            Self::HistorySearch { .. } => "history.search",
            Self::EventsGet { .. } => "events.get",
            Self::SummariesGet { .. } => "summaries.get",
            Self::SummariesRefresh { .. } => "summaries.refresh",
            Self::HandoffsPrepare { .. } => "handoffs.prepare",
            Self::RecallPrepare { .. } => "recall.prepare",
            Self::ProvidersList => "providers.list",
            Self::ProvidersProbe { .. } => "providers.probe",
            Self::ProvidersConfigure { .. } => "providers.configure",
            Self::ProvidersUsage { .. } => "providers.usage",
            Self::TurnsStart { .. } => "turns.start",
            Self::TurnsContinue { .. } => "turns.continue",
            Self::TurnsResume { .. } => "turns.resume",
            Self::TurnsHandoff { .. } => "turns.handoff",
            Self::TurnsStop { .. } => "turns.stop",
            Self::ApprovalsList { .. } => "approvals.list",
            Self::ApprovalsAnswer { .. } => "approvals.answer",
            Self::TurnsReconcile { .. } => "turns.reconcile",
            Self::PanelsRun { .. } => "panels.run",
            Self::WorkflowsPlan { .. } => "workflows.plan",
            Self::WorkflowsImplement { .. } => "workflows.implement",
            Self::WorkflowsVerify { .. } => "workflows.verify",
            Self::WorkflowsSynthesize { .. } => "workflows.synthesize",
            Self::PanelsGet { .. } => "panels.get",
            Self::PanelsList { .. } => "panels.list",
            Self::ArtifactsList { .. } => "artifacts.list",
            Self::DecisionsGet { .. } => "decisions.get",
        }
    }

    pub const fn is_desktop_command(&self) -> bool {
        !matches!(self, Self::Help { .. } | Self::TasksUsage { .. })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecoveredDeliveryState {
    Uncertain,
    NotDelivered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CommanderTaskChangedField {
    Title,
    Objective,
    FinishCondition,
    Status,
    PermissionProfile,
    PinnedInstruction,
    PinnedPath,
    Unread,
    ArchivedAt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CommanderProjectChangedField {
    Name,
    Objective,
    GithubRepo,
    RootPath,
    PstackEnabled,
    DeletedAt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ContextRefreshStatus {
    Started,
    Committed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum CommanderEvent {
    #[serde(rename = "turn.prepared", rename_all = "camelCase")]
    TurnPrepared {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        provider: CommanderProvider,
        model: Option<String>,
    },
    #[serde(rename = "turn.text.delta", rename_all = "camelCase")]
    TurnTextDelta {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        part_id: Option<String>,
    },
    #[serde(rename = "turn.text.part", rename_all = "camelCase")]
    TurnTextPart {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        part_id: String,
        state: TextPartState,
    },
    #[serde(rename = "turn.session", rename_all = "camelCase")]
    TurnSession {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        session_id: String,
    },
    #[serde(rename = "turn.route", rename_all = "camelCase")]
    TurnRoute {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_effort: Option<ProviderReasoningEffort>,
    },
    #[serde(rename = "turn.status", rename_all = "camelCase")]
    TurnStatus {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        status: TurnStatus,
        message: Option<String>,
    },
    #[serde(rename = "turn.finished", rename_all = "camelCase")]
    TurnFinished {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        outcome: CommanderTurnOutcome,
        evidence: String,
        exit_code: Option<i64>,
    },
    #[serde(rename = "turn.stop-requested", rename_all = "camelCase")]
    TurnStopRequested {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
    },
    #[serde(rename = "turn.subagent", rename_all = "camelCase")]
    TurnSubagent {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        agent: ProviderSubagent,
    },
    #[serde(rename = "turn.activity", rename_all = "camelCase")]
    TurnActivity {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        activity: ActivityKind,
        state: ActivityState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
    },
    #[serde(rename = "turn.approval", rename_all = "camelCase")]
    TurnApproval {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        state: ApprovalState,
        message: String,
        tool: Option<String>,
        /// Absent on events stored before Commander could answer requests.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval: Option<Box<CommanderApproval>>,
    },
    #[serde(rename = "turn.result", rename_all = "camelCase")]
    TurnResult {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        status: TurnResultStatus,
        usage: Option<ProviderUsageTotals>,
    },
    #[serde(rename = "turn.usage", rename_all = "camelCase")]
    TurnUsage {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        usage: ProviderUsageTotals,
    },
    #[serde(rename = "turn.recovered", rename_all = "camelCase")]
    TurnRecovered {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        delivery_state: RecoveredDeliveryState,
    },
    #[serde(rename = "turn.reconciled", rename_all = "camelCase")]
    TurnReconciled {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        turn_id: String,
        resolution: CommanderReconciliationResolution,
    },
    #[serde(rename = "task.updated", rename_all = "camelCase")]
    TaskUpdated {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
        status: CommanderTaskStatus,
        changed_fields: Vec<CommanderTaskChangedField>,
    },
    #[serde(rename = "project.updated", rename_all = "camelCase")]
    ProjectUpdated {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        changed_fields: Vec<CommanderProjectChangedField>,
    },
    #[serde(rename = "project.created", rename_all = "camelCase")]
    ProjectCreated {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
    },
    #[serde(rename = "task.created", rename_all = "camelCase")]
    TaskCreated {
        request_id: String,
        event_seq: u64,
        at: String,
        project_id: String,
        task_id: String,
    },
    #[serde(rename = "context.refresh", rename_all = "camelCase")]
    ContextRefresh {
        request_id: String,
        event_seq: u64,
        at: String,
        scope: CommanderSummaryScope,
        status: ContextRefreshStatus,
        revision: Option<u64>,
        message: Option<String>,
    },
}

impl CommanderEvent {
    pub const fn event_type(&self) -> &'static str {
        match self {
            Self::TurnPrepared { .. } => "turn.prepared",
            Self::TurnTextDelta { .. } => "turn.text.delta",
            Self::TurnTextPart { .. } => "turn.text.part",
            Self::TurnSession { .. } => "turn.session",
            Self::TurnRoute { .. } => "turn.route",
            Self::TurnStatus { .. } => "turn.status",
            Self::TurnFinished { .. } => "turn.finished",
            Self::TurnStopRequested { .. } => "turn.stop-requested",
            Self::TurnSubagent { .. } => "turn.subagent",
            Self::TurnActivity { .. } => "turn.activity",
            Self::TurnApproval { .. } => "turn.approval",
            Self::TurnResult { .. } => "turn.result",
            Self::TurnUsage { .. } => "turn.usage",
            Self::TurnRecovered { .. } => "turn.recovered",
            Self::TurnReconciled { .. } => "turn.reconciled",
            Self::TaskUpdated { .. } => "task.updated",
            Self::ProjectUpdated { .. } => "project.updated",
            Self::ProjectCreated { .. } => "project.created",
            Self::TaskCreated { .. } => "task.created",
            Self::ContextRefresh { .. } => "context.refresh",
        }
    }

    pub fn request_id(&self) -> &str {
        match self {
            Self::TurnPrepared { request_id, .. }
            | Self::TurnTextDelta { request_id, .. }
            | Self::TurnTextPart { request_id, .. }
            | Self::TurnSession { request_id, .. }
            | Self::TurnRoute { request_id, .. }
            | Self::TurnStatus { request_id, .. }
            | Self::TurnFinished { request_id, .. }
            | Self::TurnStopRequested { request_id, .. }
            | Self::TurnSubagent { request_id, .. }
            | Self::TurnActivity { request_id, .. }
            | Self::TurnApproval { request_id, .. }
            | Self::TurnResult { request_id, .. }
            | Self::TurnUsage { request_id, .. }
            | Self::TurnRecovered { request_id, .. }
            | Self::TurnReconciled { request_id, .. }
            | Self::TaskUpdated { request_id, .. }
            | Self::ProjectUpdated { request_id, .. }
            | Self::ProjectCreated { request_id, .. }
            | Self::TaskCreated { request_id, .. }
            | Self::ContextRefresh { request_id, .. } => request_id,
        }
    }

    pub const fn event_seq(&self) -> u64 {
        match self {
            Self::TurnPrepared { event_seq, .. }
            | Self::TurnTextDelta { event_seq, .. }
            | Self::TurnTextPart { event_seq, .. }
            | Self::TurnSession { event_seq, .. }
            | Self::TurnRoute { event_seq, .. }
            | Self::TurnStatus { event_seq, .. }
            | Self::TurnFinished { event_seq, .. }
            | Self::TurnStopRequested { event_seq, .. }
            | Self::TurnSubagent { event_seq, .. }
            | Self::TurnActivity { event_seq, .. }
            | Self::TurnApproval { event_seq, .. }
            | Self::TurnResult { event_seq, .. }
            | Self::TurnUsage { event_seq, .. }
            | Self::TurnRecovered { event_seq, .. }
            | Self::TurnReconciled { event_seq, .. }
            | Self::TaskUpdated { event_seq, .. }
            | Self::ProjectUpdated { event_seq, .. }
            | Self::ProjectCreated { event_seq, .. }
            | Self::TaskCreated { event_seq, .. }
            | Self::ContextRefresh { event_seq, .. } => *event_seq,
        }
    }

    pub fn at(&self) -> &str {
        match self {
            Self::TurnPrepared { at, .. }
            | Self::TurnTextDelta { at, .. }
            | Self::TurnTextPart { at, .. }
            | Self::TurnSession { at, .. }
            | Self::TurnRoute { at, .. }
            | Self::TurnStatus { at, .. }
            | Self::TurnFinished { at, .. }
            | Self::TurnStopRequested { at, .. }
            | Self::TurnSubagent { at, .. }
            | Self::TurnActivity { at, .. }
            | Self::TurnApproval { at, .. }
            | Self::TurnResult { at, .. }
            | Self::TurnUsage { at, .. }
            | Self::TurnRecovered { at, .. }
            | Self::TurnReconciled { at, .. }
            | Self::TaskUpdated { at, .. }
            | Self::ProjectUpdated { at, .. }
            | Self::ProjectCreated { at, .. }
            | Self::TaskCreated { at, .. }
            | Self::ContextRefresh { at, .. } => at,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderArtifactSource {
    Activity,
    Workspace,
    Output,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTurnArtifact {
    pub id: String,
    pub turn_id: String,
    pub task_id: String,
    pub kind: CommanderArtifactKind,
    pub path_or_url: String,
    pub label: String,
    pub source: CommanderArtifactSource,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderApprovalKind {
    Command,
    FileChange,
    FileRead,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderApprovalState {
    Pending,
    Allowed,
    Declined,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderApprovalAnswer {
    AllowOnce,
    AllowThread,
    Decline,
}

/// Who closed a request. Only `user`, `thread-rule` and `skill-folder` can allow one.
/// A hidden turn's reads of its own project are not saved as requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderApprovalDecider {
    User,
    ThreadRule,
    SkillFolder,
    ReadOnly,
    Stop,
    Commander,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderApproval {
    pub id: String,
    pub task_id: String,
    pub turn_id: String,
    pub provider: CommanderProvider,
    pub kind: CommanderApprovalKind,
    /// The exact command or path, with recognized credentials removed.
    pub target: String,
    pub reason: Option<String>,
    pub outside_sandbox: bool,
    pub can_allow_thread: bool,
    pub state: CommanderApprovalState,
    pub answer: Option<CommanderApprovalAnswer>,
    pub decided_by: Option<CommanderApprovalDecider>,
    pub requested_at: String,
    pub answered_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderDecisionRow {
    pub ts: String,
    pub phase: String,
    pub decision: String,
    pub why: String,
    pub evidence: String,
    pub result: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderDoctorStatus {
    Ok,
    Warn,
    Missing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderDoctorCheck {
    pub id: String,
    pub status: CommanderDoctorStatus,
    pub detail: String,
    pub fix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderProjectDoctor {
    pub project_id: String,
    pub root_path: String,
    pub ready: bool,
    pub checks: Vec<CommanderDoctorCheck>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubIssue {
    pub number: u64,
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRepository {
    pub name_with_owner: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderProject {
    pub pstack_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_repo: Option<String>,
    pub id: String,
    pub root_path: String,
    pub name: String,
    pub objective: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderGitFileChange {
    pub path: String,
    pub added: Option<u64>,
    pub removed: Option<u64>,
    pub untracked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommanderGitSummary {
    Unavailable,
    Available {
        branch: Option<String>,
        files: Vec<CommanderGitFileChange>,
        truncated: bool,
    },
}

impl Serialize for CommanderGitSummary {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Unavailable => {
                let mut map = serializer.serialize_map(Some(1))?;
                map.serialize_entry("available", &false)?;
                map.end()
            }
            Self::Available {
                branch,
                files,
                truncated,
            } => {
                let mut map = serializer.serialize_map(Some(4))?;
                map.serialize_entry("available", &true)?;
                map.serialize_entry("branch", branch)?;
                map.serialize_entry("files", files)?;
                map.serialize_entry("truncated", truncated)?;
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for CommanderGitSummary {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct GitSummaryVisitor;

        impl<'de> Visitor<'de> for GitSummaryVisitor {
            type Value = CommanderGitSummary;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a CommanderGitSummary object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut available: Option<bool> = None;
                let mut branch: Option<Option<String>> = None;
                let mut files: Option<Vec<CommanderGitFileChange>> = None;
                let mut truncated: Option<bool> = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "available" => available = Some(map.next_value()?),
                        "branch" => branch = Some(map.next_value()?),
                        "files" => files = Some(map.next_value()?),
                        "truncated" => truncated = Some(map.next_value()?),
                        other => {
                            return Err(de::Error::unknown_field(
                                other,
                                &["available", "branch", "files", "truncated"],
                            ));
                        }
                    }
                }

                match available.ok_or_else(|| de::Error::missing_field("available"))? {
                    false => {
                        if branch.is_some() || files.is_some() || truncated.is_some() {
                            return Err(de::Error::custom(
                                "unavailable git summary must not include branch, files, or truncated",
                            ));
                        }
                        Ok(CommanderGitSummary::Unavailable)
                    }
                    true => Ok(CommanderGitSummary::Available {
                        branch: branch.ok_or_else(|| de::Error::missing_field("branch"))?,
                        files: files.ok_or_else(|| de::Error::missing_field("files"))?,
                        truncated: truncated
                            .ok_or_else(|| de::Error::missing_field("truncated"))?,
                    }),
                }
            }
        }

        deserializer.deserialize_map(GitSummaryVisitor)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderGitDiff {
    pub path: String,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderSubagentProvider {
    Codex,
    Claude,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderSubagentState {
    Started,
    Completed,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderSubagentMessage {
    pub role: ProviderSubagentRole,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderSubagent {
    pub id: String,
    pub turn_id: String,
    pub provider: CommanderSubagentProvider,
    pub name: Option<String>,
    pub state: CommanderSubagentState,
    pub messages: Vec<CommanderSubagentMessage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTaskOverview {
    pub git: CommanderGitSummary,
    pub subagents: Vec<CommanderSubagent>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderWorktreeStatus {
    pub task_id: String,
    pub active: bool,
    pub exists: bool,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub base_branch: Option<String>,
    pub dirty: bool,
    pub head: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTask {
    pub archived_at: Option<String>,
    pub unread: bool,
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub objective: String,
    pub finish_condition: String,
    pub status: CommanderTaskStatus,
    pub kind: CommanderTaskKind,
    pub permission_profile: CommanderPermissionProfile,
    pub pinned_instruction: String,
    pub pinned_path: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub worktree_base: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderPanelSeatOutcome {
    Completed,
    Failed,
    Cancelled,
    Uncertain,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderPanelSeatResult {
    pub provider: CommanderProvider,
    pub task_id: String,
    pub turn_id: Option<String>,
    pub worktree_path: Option<String>,
    pub outcome: CommanderPanelSeatOutcome,
    pub assistant_text: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderPanelStatus {
    Running,
    Completed,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderPanel {
    pub id: String,
    pub project_id: String,
    pub prompt: String,
    pub providers: Vec<CommanderProvider>,
    pub judge_provider: CommanderProvider,
    pub judge_model: Option<String>,
    pub judge_task_id: Option<String>,
    pub judge_turn_id: Option<String>,
    pub judge_text: String,
    pub cross_vendor: bool,
    pub seats: Vec<CommanderPanelSeatResult>,
    pub status: CommanderPanelStatus,
    pub created_at: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderMessageRole {
    User,
    Assistant,
    System,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderMessagePart {
    pub id: String,
    pub text: String,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderMessage {
    pub id: String,
    pub task_id: String,
    pub turn_id: Option<String>,
    pub ordinal: u64,
    pub role: CommanderMessageRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_parts: Option<Vec<CommanderMessagePart>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue: Option<CommanderMessageIssue>,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderTurnProvider {
    Codex,
    Claude,
    Antigravity,
    Unknown,
}

impl From<ProviderId> for CommanderTurnProvider {
    fn from(value: ProviderId) -> Self {
        match value {
            ProviderId::Codex => Self::Codex,
            ProviderId::Claude => Self::Claude,
            ProviderId::Antigravity => Self::Antigravity,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderDeliveryState {
    NotStarted,
    Submitting,
    Delivered,
    Uncertain,
    NotDelivered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTurn {
    pub id: String,
    pub task_id: String,
    pub ordinal: u64,
    pub provider: CommanderTurnProvider,
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ProviderReasoningEffort>,
    /// What the provider reported using. `model` and `reasoning_effort` are what was asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used: Option<CommanderLastRoute>,
    pub session_ref: Option<String>,
    pub permission_profile: CommanderPermissionProfile,
    pub pinned_instruction: Option<String>,
    pub pinned_path: Option<String>,
    pub execution_root: Option<String>,
    pub finish_verdict: Option<CommanderFinishVerdict>,
    pub finish_evidence: Option<String>,
    pub delivery_state: CommanderDeliveryState,
    pub outcome: Option<CommanderTurnOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reconciled_as_delivered: Option<bool>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderSummary {
    pub scope: CommanderSummaryScope,
    pub revision: Option<u64>,
    pub content: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderSummaryRefreshState {
    Current,
    Failed,
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderSummaryRefreshItem {
    pub scope: CommanderSummaryScope,
    pub revision: Option<u64>,
    pub content: Option<String>,
    pub updated_at: Option<String>,
    pub refresh: CommanderSummaryRefreshState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderTurnSummaryRefresh {
    pub task: CommanderSummaryRefreshItem,
    pub project: CommanderSummaryRefreshItem,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderTaskSummaryRefresh {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<CommanderSummaryRefreshItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<CommanderSummaryRefreshItem>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommanderHandoffStatus {
    Ready,
    InsufficientBudget,
    Dispatched,
    Uncertain,
    NotDelivered,
    Historical,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderHandoff {
    pub id: String,
    pub task_id: String,
    pub source_turn_id: Option<String>,
    pub target_provider: Option<CommanderProvider>,
    pub target_model: Option<String>,
    pub packet: Value,
    pub status: CommanderHandoffStatus,
    pub created_at: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_nullable_field"
    )]
    pub dispatch_text: Option<Option<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderHistoryLayer {
    Projected,
    Orchestration,
    Native,
    Commander,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderStoredEvent {
    pub sequence: u64,
    pub project_id: Option<String>,
    pub request_id: Option<String>,
    pub turn_id: Option<String>,
    pub kind: String,
    pub payload: Value,
    pub at: String,
    pub history_layer: CommanderHistoryLayer,
    pub source_kind: String,
    pub source_id: Option<String>,
    pub source_sequence: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderHelpCommand {
    pub name: String,
    pub summary: String,
    pub usage: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderHelp {
    pub name: String,
    pub usage: String,
    pub summary: String,
    pub commands: Vec<CommanderHelpCommand>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderProviderStatus {
    pub provider: CommanderProvider,
    pub executable: Option<String>,
    pub installed: bool,
    pub version: Option<String>,
    pub authentication: ProviderAuthenticationStatus,
    pub models: Vec<String>,
    pub capabilities: ProviderCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pstack: Option<ProviderPstackStatus>,
    /// Route of the newest turn sent to this provider; clients preselect it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_route: Option<CommanderLastRoute>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderLastRoute {
    pub model: Option<String>,
    pub reasoning_effort: Option<ProviderReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTaskUsageMetric {
    pub tokens: Option<u64>,
    pub reported_turns: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTaskOutputRate {
    pub tokens_per_second: f64,
    pub measured_turns: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderTaskUsage {
    pub total_tokens: Option<u64>,
    pub reported_turns: u64,
    pub turn_count: u64,
    pub input: CommanderTaskUsageMetric,
    pub output: CommanderTaskUsageMetric,
    pub cached_input: CommanderTaskUsageMetric,
    pub output_rate: Option<CommanderTaskOutputRate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CommanderProviderUsageSource {
    Live,
    Cached,
    Stale,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderProviderUsageWindow {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_in_seconds: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommanderProviderUsage {
    pub provider: CommanderProvider,
    pub supported: bool,
    pub observed_at: String,
    pub source: CommanderProviderUsageSource,
    pub windows: Vec<CommanderProviderUsageWindow>,
    pub message: Option<String>,
    pub recorded_totals: ProviderUsageTotals,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum CommanderValue {
    #[serde(rename_all = "camelCase")]
    Overview {
        overview: CommanderTaskOverview,
    },
    #[serde(rename_all = "camelCase")]
    Diff {
        diff: CommanderGitDiff,
    },
    Help(CommanderHelp),
    #[serde(rename_all = "camelCase")]
    Projects {
        projects: Vec<CommanderProject>,
    },
    #[serde(rename_all = "camelCase")]
    Issues {
        issues: Vec<GitHubIssue>,
        github_repo: String,
    },
    #[serde(rename_all = "camelCase")]
    Repositories {
        repositories: Vec<GitHubRepository>,
    },
    #[serde(rename_all = "camelCase")]
    ProjectWithTasks {
        project: CommanderProject,
        tasks: Vec<CommanderTask>,
    },
    #[serde(rename_all = "camelCase")]
    Project {
        project: CommanderProject,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary_refresh: Option<CommanderSummaryRefreshItem>,
    },
    #[serde(rename_all = "camelCase")]
    Tasks {
        tasks: Vec<CommanderTask>,
    },
    #[serde(rename_all = "camelCase")]
    Worktree {
        worktree: CommanderWorktreeStatus,
        task: Box<CommanderTask>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        removed: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dry_run: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TurnStop {
        turn: Box<CommanderTurn>,
        stop_requested: bool,
    },
    #[serde(rename_all = "camelCase")]
    Approvals {
        approvals: Vec<CommanderApproval>,
    },
    #[serde(rename_all = "camelCase")]
    Approval {
        approval: Box<CommanderApproval>,
    },
    #[serde(rename_all = "camelCase")]
    TurnReconcile {
        turn: Box<CommanderTurn>,
        reconciliation: Value,
    },
    #[serde(rename_all = "camelCase")]
    Turn {
        turn: Box<CommanderTurn>,
        task: Box<CommanderTask>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        assistant_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff: Option<Box<CommanderHandoff>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary_refresh: Option<Box<CommanderTurnSummaryRefresh>>,
    },
    #[serde(rename_all = "camelCase")]
    TaskWithSummaryRefresh {
        task: Box<CommanderTask>,
        summary_refresh: CommanderTaskSummaryRefresh,
    },
    #[serde(rename_all = "camelCase")]
    Task {
        task: Box<CommanderTask>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        messages: Option<Vec<CommanderMessage>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turns: Option<Vec<CommanderTurn>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        token_usage: Option<Box<CommanderTaskUsage>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workflow: Option<Box<CommanderWorkflow>>,
    },
    #[serde(rename_all = "camelCase")]
    TokenUsage {
        token_usage: Box<CommanderTaskUsage>,
    },
    #[serde(rename_all = "camelCase")]
    Messages {
        messages: Vec<CommanderMessage>,
    },
    #[serde(rename_all = "camelCase")]
    MessagesPage {
        messages: Vec<CommanderMessage>,
        next_after_ordinal: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Events {
        events: Vec<CommanderStoredEvent>,
        next_after_sequence: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Summary {
        summary: CommanderSummary,
    },
    #[serde(rename_all = "camelCase")]
    Handoff {
        handoff: Box<CommanderHandoff>,
    },
    #[serde(rename_all = "camelCase")]
    Providers {
        providers: Vec<CommanderProviderStatus>,
    },
    #[serde(rename_all = "camelCase")]
    Provider {
        provider: Box<CommanderProviderStatus>,
    },
    #[serde(rename_all = "camelCase")]
    Usage {
        usage: Box<CommanderProviderUsage>,
    },
    #[serde(rename_all = "camelCase")]
    Panel {
        panel: Box<CommanderPanel>,
    },
    #[serde(rename_all = "camelCase")]
    Panels {
        panels: Vec<CommanderPanel>,
    },
    #[serde(rename_all = "camelCase")]
    Doctor {
        doctor: CommanderProjectDoctor,
    },
    #[serde(rename_all = "camelCase")]
    ProjectFolder {
        pstack_repo_ready: bool,
        empty_folder: bool,
        origin_repo: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Artifacts {
        artifacts: Vec<CommanderTurnArtifact>,
    },
    #[serde(rename_all = "camelCase")]
    Decisions {
        decisions: Vec<CommanderDecisionRow>,
        source_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Ok {
        #[serde(deserialize_with = "deserialize_true")]
        ok: bool,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommanderErrorPayload {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CommanderResult {
    Ok {
        request_id: String,
        command: String,
        value: CommanderValue,
    },
    Err {
        request_id: String,
        command: Option<String>,
        error: CommanderErrorPayload,
    },
}

impl CommanderResult {
    pub fn request_id(&self) -> &str {
        match self {
            Self::Ok { request_id, .. } | Self::Err { request_id, .. } => request_id,
        }
    }

    pub const fn is_ok(&self) -> bool {
        matches!(self, Self::Ok { .. })
    }
}

impl Serialize for CommanderResult {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Ok {
                request_id,
                command,
                value,
            } => {
                let mut map = serializer.serialize_map(Some(4))?;
                map.serialize_entry("ok", &true)?;
                map.serialize_entry("command", command)?;
                map.serialize_entry("requestId", request_id)?;
                map.serialize_entry("value", value)?;
                map.end()
            }
            Self::Err {
                request_id,
                command,
                error,
            } => {
                let len = if command.is_some() { 4 } else { 3 };
                let mut map = serializer.serialize_map(Some(len))?;
                map.serialize_entry("ok", &false)?;
                if let Some(command) = command {
                    map.serialize_entry("command", command)?;
                }
                map.serialize_entry("requestId", request_id)?;
                map.serialize_entry("error", error)?;
                map.end()
            }
        }
    }
}

impl<'de> Deserialize<'de> for CommanderResult {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ResultVisitor;

        impl<'de> Visitor<'de> for ResultVisitor {
            type Value = CommanderResult;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a CommanderResult object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut ok: Option<bool> = None;
                let mut request_id: Option<String> = None;
                let mut command: Option<String> = None;
                let mut value: Option<CommanderValue> = None;
                let mut error: Option<CommanderErrorPayload> = None;

                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "ok" => ok = Some(map.next_value()?),
                        "requestId" => request_id = Some(map.next_value()?),
                        "command" => command = Some(map.next_value()?),
                        "value" => value = Some(map.next_value()?),
                        "error" => error = Some(map.next_value()?),
                        other => {
                            return Err(de::Error::unknown_field(
                                other,
                                &["ok", "requestId", "command", "value", "error"],
                            ));
                        }
                    }
                }

                let ok = ok.ok_or_else(|| de::Error::missing_field("ok"))?;
                let request_id = request_id.ok_or_else(|| de::Error::missing_field("requestId"))?;

                if ok {
                    if error.is_some() {
                        return Err(de::Error::custom(
                            "ok CommanderResult must not contain error",
                        ));
                    }
                    Ok(CommanderResult::Ok {
                        request_id,
                        command: command.ok_or_else(|| de::Error::missing_field("command"))?,
                        value: value.ok_or_else(|| de::Error::missing_field("value"))?,
                    })
                } else {
                    if value.is_some() {
                        return Err(de::Error::custom(
                            "error CommanderResult must not contain value",
                        ));
                    }
                    Ok(CommanderResult::Err {
                        request_id,
                        command,
                        error: error.ok_or_else(|| de::Error::missing_field("error"))?,
                    })
                }
            }
        }

        deserializer.deserialize_map(ResultVisitor)
    }
}

pub fn parse_github_repo(value: &str) -> Result<String, CommanderInputError> {
    let mut repo = value.trim();
    if repo.len() >= 19 && repo[..19].eq_ignore_ascii_case("https://github.com/") {
        repo = &repo[19..];
    }
    if let Some(stripped) = repo.strip_suffix('/') {
        repo = stripped;
    }
    if repo.len() >= 4 && repo[repo.len() - 4..].eq_ignore_ascii_case(".git") {
        repo = &repo[..repo.len() - 4];
    }

    let Some((owner, name)) = repo.split_once('/') else {
        return Err(CommanderInputError::new(
            "githubRepo",
            "must be owner/repository or a GitHub.com repository URL",
        ));
    };
    if name.contains('/') {
        return Err(CommanderInputError::new(
            "githubRepo",
            "must be owner/repository or a GitHub.com repository URL",
        ));
    }

    let owner_bytes = owner.as_bytes();
    let owner_valid = !owner_bytes.is_empty()
        && owner_bytes.len() <= 39
        && owner_bytes[0].is_ascii_alphanumeric()
        && owner_bytes[owner_bytes.len() - 1].is_ascii_alphanumeric()
        && owner_bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'-');

    let name_bytes = name.as_bytes();
    let name_valid = !name_bytes.is_empty()
        && name_bytes.len() <= 100
        && name != "."
        && name != ".."
        && name_bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));

    if !owner_valid || !name_valid {
        return Err(CommanderInputError::new(
            "githubRepo",
            "must be owner/repository or a GitHub.com repository URL",
        ));
    }
    Ok(repo.to_owned())
}

pub fn parse_github_issue_ref(value: &Value) -> Result<GitHubIssueRef, CommanderInputError> {
    let record = as_object(value, "command")?;
    exact_keys(record, &["repo", "number"])?;
    let number = optional_count(record, "number", MAX_SAFE_INTEGER)?
        .filter(|&n| n > 0)
        .ok_or_else(|| CommanderInputError::new("number", "must be a positive issue number"))?;
    let raw_repo = record
        .get("repo")
        .and_then(Value::as_str)
        .ok_or_else(|| CommanderInputError::new("githubRepo", "must be a GitHub repository"))?;
    Ok(GitHubIssueRef {
        repo: parse_github_repo(raw_repo)?,
        number,
    })
}

pub fn parse_commander_message_issue(
    value: &Value,
) -> Result<CommanderMessageIssue, CommanderInputError> {
    let record = as_object(value, "githubIssue")?;
    exact_keys(record, &["repo", "number", "title"])?;
    let number = optional_count(record, "number", MAX_SAFE_INTEGER)?
        .filter(|&n| n > 0)
        .ok_or_else(|| CommanderInputError::new("number", "must be a positive issue number"))?;
    let raw_repo = record
        .get("repo")
        .and_then(Value::as_str)
        .ok_or_else(|| CommanderInputError::new("githubRepo", "must be a GitHub repository"))?;
    Ok(CommanderMessageIssue {
        repo: parse_github_repo(raw_repo)?,
        number,
        title: optional_text(record, "title", 1000)?,
    })
}

fn as_object<'a>(
    value: &'a Value,
    field: &str,
) -> Result<&'a Map<String, Value>, CommanderInputError> {
    value
        .as_object()
        .ok_or_else(|| CommanderInputError::new(field, "must be an object"))
}

fn exact_keys(record: &Map<String, Value>, allowed: &[&str]) -> Result<(), CommanderInputError> {
    for key in record.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(CommanderInputError::new(key, "is not supported"));
        }
    }
    Ok(())
}

fn required_string(
    record: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<String, CommanderInputError> {
    let Some(s) = record.get(key).and_then(Value::as_str) else {
        return Err(CommanderInputError::new(
            key,
            &format!("must be a non-empty string of at most {max} characters"),
        ));
    };
    let len = utf16_len(s);
    if len == 0 || len > max {
        return Err(CommanderInputError::new(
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
) -> Result<Option<String>, CommanderInputError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_string(record, key, max).map(Some)
}

fn required_text(
    record: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<String, CommanderInputError> {
    let Some(s) = record.get(key).and_then(Value::as_str) else {
        return Err(CommanderInputError::new(
            key,
            &format!("must be a string of at most {max} characters"),
        ));
    };
    if utf16_len(s) > max {
        return Err(CommanderInputError::new(
            key,
            &format!("must be a string of at most {max} characters"),
        ));
    }
    Ok(s.to_owned())
}

fn optional_text(
    record: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<String>, CommanderInputError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_text(record, key, max).map(Some)
}

fn optional_nullable_string(
    record: &Map<String, Value>,
    key: &str,
    max: usize,
) -> Result<Option<Option<String>>, CommanderInputError> {
    match record.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(_) => required_string(record, key, max).map(|s| Some(Some(s))),
    }
}

fn required_bool(record: &Map<String, Value>, key: &str) -> Result<bool, CommanderInputError> {
    record
        .get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| CommanderInputError::new(key, "must be boolean"))
}

fn optional_bool(
    record: &Map<String, Value>,
    key: &str,
) -> Result<Option<bool>, CommanderInputError> {
    if !record.contains_key(key) {
        return Ok(None);
    }
    required_bool(record, key).map(Some)
}

fn parse_provider(
    record: &Map<String, Value>,
    key: &str,
) -> Result<CommanderProvider, CommanderInputError> {
    let raw = required_string(record, key, 32)?;
    ProviderId::from_str(&raw).map_err(|msg| CommanderInputError::new(key, msg))
}

fn parse_route(value: &Value) -> Result<CommanderRoute, CommanderInputError> {
    let record = as_object(value, "command")?;
    exact_keys(record, &["provider", "model"])?;
    let provider = parse_provider(record, "provider")?;
    let model = optional_string(record, "model", 128)?;
    if let Some(ref m) = model {
        if !is_provider_model_id(m) {
            return Err(CommanderInputError::new("model", "must be a model ID"));
        }
    }
    Ok(CommanderRoute { provider, model })
}

fn parse_routes(
    record: &Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
) -> Result<Vec<CommanderRoute>, CommanderInputError> {
    let Some(arr) = record.get(key).and_then(Value::as_array) else {
        return Err(CommanderInputError::new(
            key,
            &format!("must be an array of {min} to {max} provider routes"),
        ));
    };
    if arr.len() < min || arr.len() > max {
        return Err(CommanderInputError::new(
            key,
            &format!("must be an array of {min} to {max} provider routes"),
        ));
    }
    let mut result = Vec::with_capacity(arr.len());
    let mut seen = HashSet::with_capacity(arr.len());
    for entry in arr {
        let route = parse_route(entry)?;
        if !seen.insert(route.provider) {
            return Err(CommanderInputError::new(
                key,
                "must not contain duplicate providers",
            ));
        }
        result.push(route);
    }
    Ok(result)
}

fn parse_provider_list(
    record: &Map<String, Value>,
    key: &str,
) -> Result<Vec<CommanderProvider>, CommanderInputError> {
    let Some(arr) = record.get(key).and_then(Value::as_array) else {
        return Err(CommanderInputError::new(
            key,
            "must be an array of 2 to 6 providers",
        ));
    };
    if arr.len() < 2 || arr.len() > 6 {
        return Err(CommanderInputError::new(
            key,
            "must be an array of 2 to 6 providers",
        ));
    }
    let mut result = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(s) = entry.as_str() else {
            return Err(CommanderInputError::new(
                key,
                "must contain only codex, claude, or antigravity",
            ));
        };
        let p = ProviderId::from_str(s).map_err(|_| {
            CommanderInputError::new(key, "must contain only codex, claude, or antigravity")
        })?;
        result.push(p);
    }
    Ok(result)
}

fn parse_workflow_kind(
    record: &Map<String, Value>,
) -> Result<CommanderWorkflowKind, CommanderInputError> {
    let raw = required_string(record, "kind", 32)?;
    CommanderWorkflowKind::from_str(&raw).map_err(|msg| CommanderInputError::new("kind", msg))
}

fn parse_workflow_tier(
    record: &Map<String, Value>,
) -> Result<CommanderWorkflowTier, CommanderInputError> {
    let Some(n) = record.get("tier").and_then(Value::as_u64) else {
        return Err(CommanderInputError::new(
            "tier",
            "must be an integer from 1 to 4",
        ));
    };
    u8::try_from(n)
        .ok()
        .and_then(|v| CommanderWorkflowTier::try_from(v).ok())
        .ok_or_else(|| CommanderInputError::new("tier", "must be an integer from 1 to 4"))
}

fn optional_status(
    record: &Map<String, Value>,
) -> Result<Option<CommanderTaskStatus>, CommanderInputError> {
    let Some(raw) = record.get("status") else {
        return Ok(None);
    };
    let Some(s) = raw.as_str() else {
        return Err(CommanderInputError::new(
            "status",
            "must be one of open, active, paused, blocked, completed",
        ));
    };
    CommanderTaskStatus::from_str(s)
        .map(Some)
        .map_err(|msg| CommanderInputError::new("status", msg))
}

fn optional_task_kind(
    record: &Map<String, Value>,
) -> Result<Option<CommanderTaskKind>, CommanderInputError> {
    let Some(raw) = record.get("kind") else {
        return Ok(None);
    };
    let Some(s) = raw.as_str() else {
        return Err(CommanderInputError::new(
            "kind",
            "must be one of standard, seat",
        ));
    };
    CommanderTaskKind::from_str(s)
        .map(Some)
        .map_err(|msg| CommanderInputError::new("kind", msg))
}

fn optional_permission_profile(
    record: &Map<String, Value>,
) -> Result<Option<CommanderPermissionProfile>, CommanderInputError> {
    let Some(raw) = record.get("permissionProfile") else {
        return Ok(None);
    };
    let Some(s) = raw.as_str() else {
        return Err(CommanderInputError::new(
            "permissionProfile",
            "must be one of read-only, auto, workspace-write",
        ));
    };
    ProviderPermissionProfile::from_str(s)
        .map(Some)
        .map_err(|msg| CommanderInputError::new("permissionProfile", msg))
}

fn optional_reasoning_effort(
    record: &Map<String, Value>,
) -> Result<Option<ProviderReasoningEffort>, CommanderInputError> {
    let Some(raw) = record.get("reasoningEffort") else {
        return Ok(None);
    };
    let Some(s) = raw.as_str() else {
        return Err(CommanderInputError::new(
            "reasoningEffort",
            "must be low, medium, high, xhigh, or max",
        ));
    };
    ProviderReasoningEffort::from_str(s)
        .map(Some)
        .map_err(|msg| CommanderInputError::new("reasoningEffort", msg))
}

fn optional_count(
    record: &Map<String, Value>,
    key: &str,
    max: u64,
) -> Result<Option<u64>, CommanderInputError> {
    let Some(raw) = record.get(key) else {
        return Ok(None);
    };
    let Some(n) = raw.as_u64() else {
        return Err(CommanderInputError::new(
            key,
            &format!("must be an integer from 0 to {max}"),
        ));
    };
    if n > max || n > MAX_SAFE_INTEGER {
        return Err(CommanderInputError::new(
            key,
            &format!("must be an integer from 0 to {max}"),
        ));
    }
    Ok(Some(n))
}

fn optional_limit(
    record: &Map<String, Value>,
    key: &str,
) -> Result<Option<u32>, CommanderInputError> {
    let Some(n) = optional_count(record, key, 1000)? else {
        return Ok(None);
    };
    if n == 0 {
        return Err(CommanderInputError::new(key, "must be at least 1"));
    }
    Ok(Some(n as u32))
}

fn parse_summary_scope(
    value: Option<&Value>,
) -> Result<CommanderSummaryScope, CommanderInputError> {
    let record = as_object(
        value.ok_or_else(|| CommanderInputError::new("scope", "must be an object"))?,
        "scope",
    )?;
    let kind = match record.get("kind").and_then(Value::as_str) {
        Some("project") => CommanderSummaryScopeKind::Project,
        Some("task") => CommanderSummaryScopeKind::Task,
        _ => {
            return Err(CommanderInputError::new(
                "scope.kind",
                "must be project or task",
            ))
        }
    };
    exact_keys(record, &["kind", "id"])?;
    Ok(CommanderSummaryScope {
        kind,
        id: required_string(record, "id", 256)?,
    })
}

fn is_safe_workspace_relative_path(path: &str) -> bool {
    if path.contains('\0') || path.contains('\\') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !path
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
}

pub fn parse_commander_command(value: Value) -> Result<CommanderCommand, CommanderInputError> {
    let record = as_object(&value, "command")?;
    let cmd_type = required_string(record, "type", 64)?;

    match cmd_type.as_str() {
        "help" => {
            exact_keys(record, &["type", "topic"])?;
            Ok(CommanderCommand::Help {
                topic: optional_string(record, "topic", 100)?,
            })
        }
        "projects.list" => {
            exact_keys(record, &["type"])?;
            Ok(CommanderCommand::ProjectsList)
        }
        "providers.list" => {
            exact_keys(record, &["type"])?;
            Ok(CommanderCommand::ProvidersList)
        }
        "projects.create" => {
            exact_keys(
                record,
                &[
                    "type",
                    "rootPath",
                    "name",
                    "objective",
                    "githubRepo",
                    "pstackEnabled",
                ],
            )?;
            let pstack_enabled = if record.contains_key("pstackEnabled") {
                required_bool(record, "pstackEnabled")?
            } else {
                false
            };
            let root_path = required_string(record, "rootPath", 4096)?;
            let github_repo = match record.get("githubRepo") {
                None => None,
                Some(v) => {
                    let raw = v.as_str().ok_or_else(|| {
                        CommanderInputError::new("githubRepo", "must be a GitHub repository")
                    })?;
                    Some(parse_github_repo(raw)?)
                }
            };
            Ok(CommanderCommand::ProjectsCreate {
                pstack_enabled,
                root_path,
                name: optional_string(record, "name", 256)?,
                objective: optional_text(record, "objective", 20_000)?,
                github_repo,
            })
        }
        "projects.issues" => {
            exact_keys(record, &["type", "projectId"])?;
            Ok(CommanderCommand::ProjectsIssues {
                project_id: required_string(record, "projectId", 256)?,
            })
        }
        "projects.get" => {
            exact_keys(record, &["type", "projectId"])?;
            Ok(CommanderCommand::ProjectsGet {
                project_id: required_string(record, "projectId", 256)?,
            })
        }
        "projects.repositories" => {
            exact_keys(record, &["type"])?;
            Ok(CommanderCommand::ProjectsRepositories)
        }
        "projects.clone" => {
            exact_keys(record, &["type", "githubRepo", "rootPath"])?;
            Ok(CommanderCommand::ProjectsClone {
                github_repo: parse_github_repo(&required_string(record, "githubRepo", 180)?)?,
                root_path: required_string(record, "rootPath", 4096)?,
            })
        }
        "projects.inspect" => {
            exact_keys(record, &["type", "rootPath"])?;
            Ok(CommanderCommand::ProjectsInspect {
                root_path: required_string(record, "rootPath", 4096)?,
            })
        }
        "projects.doctor" => {
            exact_keys(record, &["type", "projectId"])?;
            Ok(CommanderCommand::ProjectsDoctor {
                project_id: required_string(record, "projectId", 256)?,
            })
        }
        "projects.delete" => {
            exact_keys(record, &["type", "projectId"])?;
            Ok(CommanderCommand::ProjectsDelete {
                project_id: required_string(record, "projectId", 256)?,
            })
        }
        "projects.update" => {
            exact_keys(
                record,
                &[
                    "type",
                    "projectId",
                    "name",
                    "objective",
                    "githubRepo",
                    "rootPath",
                    "pstackEnabled",
                ],
            )?;
            let name = optional_string(record, "name", 256)?;
            let objective = optional_text(record, "objective", 20_000)?;
            let root_path = optional_string(record, "rootPath", 4096)?;
            let pstack_enabled = optional_bool(record, "pstackEnabled")?;
            let github_repo = match record.get("githubRepo") {
                None => None,
                Some(Value::String(s)) if s.is_empty() => Some(String::new()),
                Some(Value::String(s)) => Some(parse_github_repo(s)?),
                Some(_) => {
                    return Err(CommanderInputError::new(
                        "githubRepo",
                        "must be a GitHub repository",
                    ));
                }
            };
            if name.is_none()
                && objective.is_none()
                && github_repo.is_none()
                && root_path.is_none()
                && pstack_enabled.is_none()
            {
                return Err(CommanderInputError::new(
                    "update",
                    "must include a project setting",
                ));
            }
            Ok(CommanderCommand::ProjectsUpdate {
                project_id: required_string(record, "projectId", 256)?,
                name,
                objective,
                github_repo,
                root_path,
                pstack_enabled,
            })
        }
        "tasks.list" => {
            exact_keys(
                record,
                &["type", "projectId", "status", "archived", "unreadOnly"],
            )?;
            Ok(CommanderCommand::TasksList {
                project_id: required_string(record, "projectId", 256)?,
                status: optional_status(record)?,
                archived: optional_bool(record, "archived")?,
                unread_only: optional_bool(record, "unreadOnly")?,
            })
        }
        "tasks.create" => {
            exact_keys(
                record,
                &[
                    "type",
                    "projectId",
                    "title",
                    "objective",
                    "finishCondition",
                    "permissionProfile",
                    "pinnedInstruction",
                    "pinnedPath",
                    "kind",
                ],
            )?;
            Ok(CommanderCommand::TasksCreate {
                project_id: required_string(record, "projectId", 256)?,
                title: required_string(record, "title", 1000)?,
                objective: optional_text(record, "objective", 20_000)?,
                finish_condition: optional_text(record, "finishCondition", 10_000)?,
                permission_profile: optional_permission_profile(record)?,
                pinned_instruction: optional_text(record, "pinnedInstruction", 8000)?,
                pinned_path: optional_nullable_string(record, "pinnedPath", 4096)?,
                kind: optional_task_kind(record)?,
            })
        }
        "tasks.get" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::TasksGet {
                task_id: required_string(record, "taskId", 256)?,
            })
        }
        "tasks.overview" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::TasksOverview {
                task_id: required_string(record, "taskId", 256)?,
            })
        }
        "tasks.usage" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::TasksUsage {
                task_id: required_string(record, "taskId", 256)?,
            })
        }
        "tasks.archive" => {
            exact_keys(record, &["type", "taskId", "archived"])?;
            Ok(CommanderCommand::TasksArchive {
                task_id: required_string(record, "taskId", 256)?,
                archived: required_bool(record, "archived")?,
            })
        }
        "tasks.delete" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::TasksDelete {
                task_id: required_string(record, "taskId", 256)?,
            })
        }
        "tasks.diff" => {
            exact_keys(record, &["type", "taskId", "path"])?;
            let path = required_string(record, "path", 4096)?;
            if !is_safe_workspace_relative_path(&path) {
                return Err(CommanderInputError::new(
                    "path",
                    "must be a relative file path within the task workspace",
                ));
            }
            Ok(CommanderCommand::TasksDiff {
                task_id: required_string(record, "taskId", 256)?,
                path,
            })
        }
        "tasks.update" => {
            exact_keys(
                record,
                &[
                    "type",
                    "taskId",
                    "title",
                    "objective",
                    "finishCondition",
                    "status",
                    "permissionProfile",
                    "pinnedInstruction",
                    "pinnedPath",
                    "unread",
                ],
            )?;
            let title = optional_string(record, "title", 1000)?;
            let objective = optional_text(record, "objective", 20_000)?;
            let finish_condition = optional_text(record, "finishCondition", 10_000)?;
            let status = optional_status(record)?;
            let permission_profile = optional_permission_profile(record)?;
            let pinned_instruction = optional_text(record, "pinnedInstruction", 8000)?;
            let pinned_path = optional_nullable_string(record, "pinnedPath", 4096)?;
            let unread = optional_bool(record, "unread")?;
            if title.is_none()
                && objective.is_none()
                && finish_condition.is_none()
                && status.is_none()
                && permission_profile.is_none()
                && pinned_instruction.is_none()
                && pinned_path.is_none()
                && unread.is_none()
            {
                return Err(CommanderInputError::new(
                    "update",
                    "must include title, objective, finishCondition, status, permissionProfile, pinnedInstruction, or pinnedPath",
                ));
            }
            Ok(CommanderCommand::TasksUpdate {
                task_id: required_string(record, "taskId", 256)?,
                title,
                objective,
                finish_condition,
                status,
                permission_profile,
                pinned_instruction,
                pinned_path,
                unread,
            })
        }
        "tasks.worktree.create" => {
            exact_keys(record, &["type", "taskId", "baseBranch"])?;
            Ok(CommanderCommand::TasksWorktreeCreate {
                task_id: required_string(record, "taskId", 256)?,
                base_branch: optional_string(record, "baseBranch", 128)?,
            })
        }
        "tasks.worktree.status" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::TasksWorktreeStatus {
                task_id: required_string(record, "taskId", 256)?,
            })
        }
        "tasks.worktree.remove" => {
            exact_keys(record, &["type", "taskId", "dryRun"])?;
            let dry_run = optional_bool(record, "dryRun")?.filter(|&v| v);
            Ok(CommanderCommand::TasksWorktreeRemove {
                task_id: required_string(record, "taskId", 256)?,
                dry_run,
            })
        }
        "history.get" => {
            exact_keys(record, &["type", "taskId", "afterOrdinal", "limit"])?;
            Ok(CommanderCommand::HistoryGet {
                task_id: required_string(record, "taskId", 256)?,
                after_ordinal: optional_count(record, "afterOrdinal", MAX_SAFE_INTEGER)?,
                limit: optional_limit(record, "limit")?,
            })
        }
        "history.search" => {
            exact_keys(record, &["type", "projectId", "query", "limit"])?;
            Ok(CommanderCommand::HistorySearch {
                project_id: required_string(record, "projectId", 256)?,
                query: required_string(record, "query", 2000)?,
                limit: optional_limit(record, "limit")?,
            })
        }
        "events.get" => {
            exact_keys(
                record,
                &["type", "taskId", "afterSequence", "requestId", "limit"],
            )?;
            Ok(CommanderCommand::EventsGet {
                task_id: required_string(record, "taskId", 256)?,
                after_sequence: optional_count(record, "afterSequence", MAX_SAFE_INTEGER)?,
                request_id: optional_string(record, "requestId", 256)?,
                limit: optional_limit(record, "limit")?,
            })
        }
        "summaries.get" => {
            exact_keys(record, &["type", "scope"])?;
            Ok(CommanderCommand::SummariesGet {
                scope: parse_summary_scope(record.get("scope"))?,
            })
        }
        "summaries.refresh" => {
            exact_keys(record, &["type", "scope"])?;
            Ok(CommanderCommand::SummariesRefresh {
                scope: parse_summary_scope(record.get("scope"))?,
            })
        }
        "handoffs.prepare" => {
            exact_keys(record, &["type", "taskId", "currentRequest", "maxChars"])?;
            Ok(CommanderCommand::HandoffsPrepare {
                task_id: required_string(record, "taskId", 256)?,
                current_request: required_string(record, "currentRequest", 20_000)?,
                max_chars: optional_count(record, "maxChars", 100_000)?.map(|n| n as u32),
            })
        }
        "recall.prepare" => {
            exact_keys(
                record,
                &["type", "taskId", "scope", "days", "query", "maxChars"],
            )?;
            let scope = match record.get("scope") {
                None => None,
                Some(Value::String(s)) if s == "task" => Some(CommanderRecallScope::Task),
                Some(Value::String(s)) if s == "project" => Some(CommanderRecallScope::Project),
                Some(_) => {
                    return Err(CommanderInputError::new("scope", "must be task or project"));
                }
            };
            let days = optional_count(record, "days", 3650)?;
            if days == Some(0) {
                return Err(CommanderInputError::new("days", "must be at least 1"));
            }
            Ok(CommanderCommand::RecallPrepare {
                task_id: required_string(record, "taskId", 256)?,
                scope,
                days: days.map(|n| n as u32),
                query: optional_string(record, "query", 2000)?,
                max_chars: optional_count(record, "maxChars", 32_000)?.map(|n| n as u32),
            })
        }
        "providers.usage" => {
            exact_keys(record, &["type", "provider", "refresh", "cacheOnly"])?;
            let cache_only = optional_bool(record, "cacheOnly")?;
            let refresh = optional_bool(record, "refresh")?;
            if cache_only == Some(true) && refresh == Some(true) {
                return Err(CommanderInputError::new(
                    "cacheOnly",
                    "cannot force a refresh",
                ));
            }
            Ok(CommanderCommand::ProvidersUsage {
                provider: parse_provider(record, "provider")?,
                refresh: refresh.filter(|&v| v),
                cache_only: cache_only.filter(|&v| v),
            })
        }
        "providers.probe" => {
            exact_keys(record, &["type", "provider"])?;
            Ok(CommanderCommand::ProvidersProbe {
                provider: parse_provider(record, "provider")?,
            })
        }
        "providers.configure" => {
            exact_keys(record, &["type", "provider", "executable"])?;
            Ok(CommanderCommand::ProvidersConfigure {
                provider: parse_provider(record, "provider")?,
                executable: optional_nullable_string(record, "executable", 4096)?,
            })
        }
        "turns.start" => {
            exact_keys(
                record,
                &[
                    "type",
                    "taskId",
                    "provider",
                    "model",
                    "reasoningEffort",
                    "prompt",
                    "displayPrompt",
                    "githubIssue",
                    "recallHandoffId",
                ],
            )?;
            let github_issue = match record.get("githubIssue") {
                None => None,
                Some(raw) => Some(parse_commander_message_issue(raw)?),
            };
            Ok(CommanderCommand::TurnsStart {
                task_id: required_string(record, "taskId", 256)?,
                provider: parse_provider(record, "provider")?,
                model: optional_string(record, "model", 256)?,
                reasoning_effort: optional_reasoning_effort(record)?,
                prompt: required_string(record, "prompt", 200_000)?,
                display_prompt: optional_text(record, "displayPrompt", 200_000)?,
                github_issue,
                recall_handoff_id: optional_string(record, "recallHandoffId", 256)?,
            })
        }
        "turns.continue" => {
            exact_keys(
                record,
                &[
                    "type",
                    "taskId",
                    "provider",
                    "model",
                    "reasoningEffort",
                    "prompt",
                    "recallHandoffId",
                ],
            )?;
            Ok(CommanderCommand::TurnsContinue {
                task_id: required_string(record, "taskId", 256)?,
                provider: parse_provider(record, "provider")?,
                model: optional_string(record, "model", 256)?,
                reasoning_effort: optional_reasoning_effort(record)?,
                prompt: optional_string(record, "prompt", 200_000)?,
                recall_handoff_id: optional_string(record, "recallHandoffId", 256)?,
            })
        }
        "turns.resume" => {
            exact_keys(
                record,
                &[
                    "type",
                    "taskId",
                    "sourceTurnId",
                    "provider",
                    "model",
                    "reasoningEffort",
                    "prompt",
                ],
            )?;
            Ok(CommanderCommand::TurnsResume {
                task_id: required_string(record, "taskId", 256)?,
                source_turn_id: required_string(record, "sourceTurnId", 256)?,
                provider: parse_provider(record, "provider")?,
                model: optional_string(record, "model", 256)?,
                reasoning_effort: optional_reasoning_effort(record)?,
                prompt: required_string(record, "prompt", 200_000)?,
            })
        }
        "turns.handoff" => {
            exact_keys(
                record,
                &[
                    "type",
                    "sourceTurnId",
                    "provider",
                    "model",
                    "reasoningEffort",
                    "prompt",
                ],
            )?;
            Ok(CommanderCommand::TurnsHandoff {
                source_turn_id: required_string(record, "sourceTurnId", 256)?,
                provider: parse_provider(record, "provider")?,
                model: optional_string(record, "model", 256)?,
                reasoning_effort: optional_reasoning_effort(record)?,
                prompt: required_string(record, "prompt", 20_000)?,
            })
        }
        "turns.stop" => {
            exact_keys(record, &["type", "turnId"])?;
            Ok(CommanderCommand::TurnsStop {
                turn_id: required_string(record, "turnId", 256)?,
            })
        }
        "approvals.list" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::ApprovalsList {
                task_id: optional_string(record, "taskId", 256)?,
            })
        }
        "approvals.answer" => {
            exact_keys(record, &["type", "approvalId", "answer"])?;
            Ok(CommanderCommand::ApprovalsAnswer {
                approval_id: required_string(record, "approvalId", 256)?,
                answer: serde_json::from_value(record.get("answer").cloned().unwrap_or_default())
                    .map_err(|_| {
                    CommanderInputError::new(
                        "answer",
                        "must be one of allow-once, allow-thread, decline",
                    )
                })?,
            })
        }
        "turns.reconcile" => {
            exact_keys(record, &["type", "turnId", "resolution", "evidence"])?;
            let resolution_raw = required_string(record, "resolution", 32)?;
            let resolution = CommanderReconciliationResolution::from_str(&resolution_raw)
                .map_err(|msg| CommanderInputError::new("resolution", msg))?;
            Ok(CommanderCommand::TurnsReconcile {
                turn_id: required_string(record, "turnId", 256)?,
                resolution,
                evidence: required_string(record, "evidence", 4000)?,
            })
        }
        "workflows.plan" => {
            exact_keys(
                record,
                &[
                    "githubIssue",
                    "type",
                    "projectId",
                    "title",
                    "objective",
                    "displayPrompt",
                    "kind",
                    "tier",
                    "planners",
                    "pstack",
                    "useWorktrees",
                    "pinnedInstruction",
                    "finishCondition",
                ],
            )?;
            let github_issue = match record.get("githubIssue") {
                None => None,
                Some(raw) => Some(parse_github_issue_ref(raw)?),
            };
            Ok(CommanderCommand::WorkflowsPlan {
                github_issue,
                project_id: required_string(record, "projectId", 256)?,
                title: required_string(record, "title", 1000)?,
                objective: required_text(record, "objective", 20_000)?,
                display_prompt: optional_text(record, "displayPrompt", 200_000)?,
                kind: parse_workflow_kind(record)?,
                tier: parse_workflow_tier(record)?,
                planners: parse_routes(record, "planners", 1, 3)?,
                pstack: required_bool(record, "pstack")?,
                use_worktrees: required_bool(record, "useWorktrees")?,
                pinned_instruction: optional_text(record, "pinnedInstruction", 8000)?,
                finish_condition: optional_text(record, "finishCondition", 10_000)?,
            })
        }
        "workflows.implement" => {
            exact_keys(
                record,
                &[
                    "type",
                    "taskId",
                    "planTurnId",
                    "implementer",
                    "allowWorkspaceWrite",
                    "fallbacks",
                ],
            )?;
            if record.get("allowWorkspaceWrite").and_then(Value::as_bool) != Some(true) {
                return Err(CommanderInputError::new(
                    "allowWorkspaceWrite",
                    "must be true for workflow implementation",
                ));
            }
            let implementer =
                parse_route(record.get("implementer").ok_or_else(|| {
                    CommanderInputError::new("implementer", "must be an object")
                })?)?;
            let fallbacks = parse_routes(record, "fallbacks", 0, 2)?;
            if fallbacks
                .iter()
                .any(|fb| fb.provider == implementer.provider)
            {
                return Err(CommanderInputError::new(
                    "fallbacks",
                    "must not duplicate the implementer or another fallback",
                ));
            }
            Ok(CommanderCommand::WorkflowsImplement {
                task_id: required_string(record, "taskId", 256)?,
                plan_turn_id: required_string(record, "planTurnId", 256)?,
                implementer,
                allow_workspace_write: true,
                fallbacks,
            })
        }
        "workflows.verify" => {
            exact_keys(record, &["type", "taskId", "verifier"])?;
            let verifier = parse_route(
                record
                    .get("verifier")
                    .ok_or_else(|| CommanderInputError::new("verifier", "must be an object"))?,
            )?;
            Ok(CommanderCommand::WorkflowsVerify {
                task_id: required_string(record, "taskId", 256)?,
                verifier,
            })
        }
        "workflows.synthesize" => {
            exact_keys(record, &["type", "taskId", "judge"])?;
            let judge = parse_route(
                record
                    .get("judge")
                    .ok_or_else(|| CommanderInputError::new("judge", "must be an object"))?,
            )?;
            Ok(CommanderCommand::WorkflowsSynthesize {
                task_id: required_string(record, "taskId", 256)?,
                judge,
            })
        }
        "panels.run" => {
            exact_keys(
                record,
                &[
                    "type",
                    "projectId",
                    "prompt",
                    "providers",
                    "judgeProvider",
                    "judgeModel",
                    "useWorktrees",
                    "baseBranch",
                ],
            )?;
            let judge_provider = parse_provider(record, "judgeProvider")?;
            let use_worktrees = optional_bool(record, "useWorktrees")?.filter(|&v| v);
            Ok(CommanderCommand::PanelsRun {
                project_id: required_string(record, "projectId", 256)?,
                prompt: required_string(record, "prompt", 50_000)?,
                providers: parse_provider_list(record, "providers")?,
                judge_provider,
                judge_model: optional_string(record, "judgeModel", 256)?,
                use_worktrees,
                base_branch: optional_string(record, "baseBranch", 128)?,
            })
        }
        "panels.get" => {
            exact_keys(record, &["type", "panelId"])?;
            Ok(CommanderCommand::PanelsGet {
                panel_id: required_string(record, "panelId", 256)?,
            })
        }
        "panels.list" => {
            exact_keys(record, &["type", "projectId"])?;
            Ok(CommanderCommand::PanelsList {
                project_id: required_string(record, "projectId", 256)?,
            })
        }
        "artifacts.list" => {
            exact_keys(record, &["type", "taskId", "turnId"])?;
            Ok(CommanderCommand::ArtifactsList {
                task_id: required_string(record, "taskId", 256)?,
                turn_id: optional_string(record, "turnId", 256)?,
            })
        }
        "decisions.get" => {
            exact_keys(record, &["type", "taskId"])?;
            Ok(CommanderCommand::DecisionsGet {
                task_id: required_string(record, "taskId", 256)?,
            })
        }
        _ => Err(CommanderInputError::new(
            "type",
            "is not a supported Commander command",
        )),
    }
}

pub fn parse_desktop_command(value: Value) -> Result<CommanderCommand, CommanderInputError> {
    let command = parse_commander_command(value)?;
    if !command.is_desktop_command() {
        return Err(CommanderInputError::message(
            "Command is not available in the desktop app.",
        ));
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_approval_answer_must_be_present_and_known() {
        let parse = |mut command: Value| {
            command["type"] = json!("approvals.answer");
            command["approvalId"] = json!("a");
            parse_commander_command(command)
        };
        assert!(parse(json!({"answer":"decline"})).is_ok());
        for bad in [json!({}), json!({"answer":null}), json!({"answer":"yes"})] {
            assert_eq!(parse(bad).unwrap_err().code, "INVALID_COMMAND");
        }
    }

    #[test]
    fn validates_github_issue_refs_and_repos() {
        assert_eq!(
            parse_github_repo("https://github.com/Example/Demo.git").unwrap(),
            "Example/Demo"
        );
        assert_eq!(
            parse_github_repo("https://github.com/example/demo/").unwrap(),
            "example/demo"
        );

        for bad_number in [
            json!(0),
            json!(-1),
            json!(1.1),
            json!("1"),
            json!(MAX_SAFE_INTEGER + 1),
            Value::Null,
        ] {
            assert!(parse_github_issue_ref(&json!({
                "repo": "example/demo",
                "number": bad_number
            }))
            .is_err());
        }
        assert!(parse_github_issue_ref(&json!({ "repo": "example/demo" })).is_err());
        assert!(parse_github_issue_ref(&json!({
            "repo": "example/demo",
            "number": 1,
            "url": "https://other.invalid"
        }))
        .is_err());
        assert!(parse_github_issue_ref(&json!({
            "repo": "https://other.invalid/demo",
            "number": 1
        }))
        .is_err());
    }

    #[test]
    fn validates_display_prompt_and_message_issue_fields() {
        let start = parse_commander_command(json!({
            "type": "turns.start",
            "taskId": "task-1",
            "provider": "codex",
            "prompt": "full system + issue prompt",
            "displayPrompt": "",
            "githubIssue": {
                "repo": "example/demo",
                "number": 42,
                "title": "Fix export"
            }
        }))
        .unwrap();
        let serialized = serde_json::to_value(&start).unwrap();
        assert_eq!(serialized["displayPrompt"], json!(""));
        assert_eq!(
            serialized["githubIssue"],
            json!({ "repo": "example/demo", "number": 42, "title": "Fix export" })
        );

        let no_title = parse_commander_message_issue(&json!({
            "repo": "https://github.com/example/demo.git",
            "number": 7
        }))
        .unwrap();
        assert_eq!(no_title.repo, "example/demo");
        assert_eq!(no_title.number, 7);
        assert_eq!(no_title.title, None);

        for bad in [
            json!({ "repo": "example/demo", "number": 0 }),
            json!({ "repo": "example/demo", "number": MAX_SAFE_INTEGER + 1 }),
            json!({ "repo": "https://other.invalid/demo", "number": 1 }),
            json!({ "repo": "example/demo", "number": 1, "extra": true }),
            json!({ "repo": "example/demo", "number": 1, "title": "x".repeat(1001) }),
        ] {
            assert!(parse_commander_message_issue(&bad).is_err(), "{bad}");
        }

        let plan = parse_commander_command(json!({
            "type": "workflows.plan",
            "projectId": "project-1",
            "title": "Fix export",
            "objective": "Issue body",
            "displayPrompt": "",
            "githubIssue": { "repo": "example/demo", "number": 42 },
            "kind": "bug",
            "tier": 2,
            "planners": [{ "provider": "codex" }],
            "pstack": false,
            "useWorktrees": false
        }))
        .unwrap();
        assert_eq!(serde_json::to_value(&plan).unwrap()["displayPrompt"], json!(""));

        let message_json = json!({
            "id": "m1",
            "taskId": "t1",
            "turnId": "u1",
            "ordinal": 1,
            "role": "user",
            "content": "note",
            "issue": { "repo": "example/demo", "number": 42, "title": "Fix export" },
            "createdAt": "2026-12-21T12:00:00.000Z"
        });
        let msg: CommanderMessage = serde_json::from_value(message_json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&msg).unwrap(), message_json);

        let plain_json = json!({
            "id": "m2",
            "taskId": "t1",
            "turnId": "u1",
            "ordinal": 2,
            "role": "user",
            "content": "plain",
            "createdAt": "2026-12-21T12:00:00.000Z"
        });
        let plain: CommanderMessage = serde_json::from_value(plain_json.clone()).unwrap();
        assert_eq!(plain.issue, None);
        assert_eq!(serde_json::to_value(&plain).unwrap(), plain_json);
    }

    #[test]
    fn validates_workflow_commands() {
        let plan = parse_commander_command(json!({
            "type": "workflows.plan",
            "projectId": "project-1",
            "title": "A feature",
            "objective": "",
            "kind": "feature",
            "tier": 2,
            "planners": [
                { "provider": "codex" },
                { "provider": "claude", "model": "sonnet" }
            ],
            "pstack": false,
            "useWorktrees": true
        }))
        .unwrap();
        assert_eq!(plan.command_type(), "workflows.plan");
        assert_eq!(serde_json::to_value(&plan).unwrap()["tier"], json!(2));

        let err = parse_commander_command(json!({
            "type": "workflows.verify",
            "taskId": "task-1",
            "verifier": { "provider": "codex", "unexpected": true }
        }))
        .unwrap_err();
        assert!(err.message.contains("unexpected is not supported"));

        let err = parse_commander_command(json!({
            "type": "workflows.plan",
            "projectId": "project-1",
            "title": "A feature",
            "objective": "",
            "kind": "feature",
            "tier": 1,
            "planners": [
                { "provider": "codex" },
                { "provider": "codex", "model": "other" }
            ],
            "pstack": false,
            "useWorktrees": false
        }))
        .unwrap_err();
        assert!(err.message.contains("duplicate providers"));

        let err = parse_commander_command(json!({
            "type": "workflows.implement",
            "taskId": "task-1",
            "planTurnId": "turn-1",
            "implementer": { "provider": "codex" },
            "allowWorkspaceWrite": false,
            "fallbacks": []
        }))
        .unwrap_err();
        assert!(err.message.contains("allowWorkspaceWrite"));

        let err = parse_commander_command(json!({
            "type": "workflows.implement",
            "taskId": "task-1",
            "planTurnId": "turn-1",
            "implementer": { "provider": "codex" },
            "allowWorkspaceWrite": true,
            "fallbacks": [{ "provider": "codex" }]
        }))
        .unwrap_err();
        assert!(err.message.contains("implementer"));
    }

    #[test]
    fn enforces_nullable_patch_and_diff_path_and_usage_constraints() {
        let clear_pinned = parse_commander_command(json!({
            "type": "tasks.update",
            "taskId": "task-1",
            "pinnedPath": null
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&clear_pinned).unwrap(),
            json!({
                "type": "tasks.update",
                "taskId": "task-1",
                "pinnedPath": null
            })
        );

        let unread_patch = parse_commander_command(json!({
            "type": "tasks.update",
            "taskId": "task-1",
            "unread": false
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&unread_patch).unwrap(),
            json!({
                "type": "tasks.update",
                "taskId": "task-1",
                "unread": false
            })
        );

        assert!(parse_commander_command(json!({
            "type": "tasks.update",
            "taskId": "task-1"
        }))
        .is_err());

        assert!(parse_commander_command(json!({
            "type": "projects.update",
            "projectId": "p1",
            "githubRepo": ""
        }))
        .is_ok());
        assert!(parse_commander_command(json!({
            "type": "projects.update",
            "projectId": "p1"
        }))
        .is_err());

        for bad_path in [
            "../secret",
            "a/../b",
            "/abs/path",
            "C:foo",
            "a\\b",
            "./a",
            "a//b",
        ] {
            assert!(parse_commander_command(json!({
                "type": "tasks.diff",
                "taskId": "t1",
                "path": bad_path
            }))
            .is_err());
        }
        assert!(parse_commander_command(json!({
            "type": "tasks.diff",
            "taskId": "t1",
            "path": "crates/commander-protocol/src/lib.rs"
        }))
        .is_ok());

        assert!(parse_commander_command(json!({
            "type": "providers.usage",
            "provider": "codex",
            "cacheOnly": true,
            "refresh": true
        }))
        .is_err());

        assert!(parse_desktop_command(json!({ "type": "help" })).is_err());
        assert!(parse_desktop_command(json!({ "type": "tasks.usage", "taskId": "t1" })).is_err());
        assert!(parse_desktop_command(json!({ "type": "projects.list" })).is_ok());
    }

    #[test]
    fn roundtrips_all_19_commander_events() {
        let req = "1a2b3c4d-1234-4234-8234-123456789abc";
        let at = "2026-12-21T12:00:00.000Z";
        let events = vec![
            json!({ "type": "turn.prepared", "requestId": req, "eventSeq": 1, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "provider": "codex", "model": null }),
            json!({ "type": "turn.text.delta", "requestId": req, "eventSeq": 2, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "text": "hello", "partId": "part-1" }),
            json!({ "type": "turn.text.part", "requestId": req, "eventSeq": 3, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "partId": "part-1", "state": "started" }),
            json!({ "type": "turn.session", "requestId": req, "eventSeq": 4, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "sessionId": "sess-1" }),
            json!({ "type": "turn.status", "requestId": req, "eventSeq": 5, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "status": "running", "message": null }),
            json!({ "type": "turn.finished", "requestId": req, "eventSeq": 6, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "outcome": "completed", "evidence": "provider_result", "exitCode": 0 }),
            json!({ "type": "turn.stop-requested", "requestId": req, "eventSeq": 7, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1" }),
            json!({ "type": "turn.subagent", "requestId": req, "eventSeq": 8, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "agent": { "id": "sub-1", "state": "started", "name": "worker" } }),
            json!({ "type": "turn.activity", "requestId": req, "eventSeq": 9, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "activity": "command", "state": "started" }),
            json!({ "type": "turn.approval", "requestId": req, "eventSeq": 10, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "state": "required", "message": "allow?", "tool": null }),
            json!({ "type": "turn.approval", "requestId": req, "eventSeq": 20, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "state": "allowed", "message": "npm test", "tool": null,
                "approval": { "id": "a1", "taskId": "t1", "turnId": "u1", "provider": "codex", "kind": "command", "target": "npm test", "reason": null, "outsideSandbox": true, "canAllowThread": true,
                    "state": "allowed", "answer": "allow-thread", "decidedBy": "thread-rule", "requestedAt": at, "answeredAt": at } }),
            json!({ "type": "turn.result", "requestId": req, "eventSeq": 11, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "status": "success", "usage": { "inputTokens": 10 } }),
            json!({ "type": "turn.usage", "requestId": req, "eventSeq": 12, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "usage": { "totalTokens": 42 } }),
            json!({ "type": "turn.recovered", "requestId": req, "eventSeq": 13, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "deliveryState": "not-delivered" }),
            json!({ "type": "turn.reconciled", "requestId": req, "eventSeq": 14, "at": at, "projectId": "p1", "taskId": "t1", "turnId": "u1", "resolution": "delivered" }),
            json!({ "type": "task.updated", "requestId": req, "eventSeq": 15, "at": at, "projectId": "p1", "taskId": "t1", "status": "active", "changedFields": ["unread", "archivedAt"] }),
            json!({ "type": "project.updated", "requestId": req, "eventSeq": 16, "at": at, "projectId": "p1", "changedFields": ["pstackEnabled", "deletedAt"] }),
            json!({ "type": "project.created", "requestId": req, "eventSeq": 17, "at": at, "projectId": "p1" }),
            json!({ "type": "task.created", "requestId": req, "eventSeq": 18, "at": at, "projectId": "p1", "taskId": "t1" }),
            json!({ "type": "context.refresh", "requestId": req, "eventSeq": 19, "at": at, "scope": { "kind": "project", "id": "p1" }, "status": "committed", "revision": 3, "message": null }),
        ];

        assert_eq!(events.len(), 20);
        for raw in events {
            let expected_type = raw["type"].as_str().unwrap().to_owned();
            let parsed: CommanderEvent = serde_json::from_value(raw.clone()).unwrap();
            assert_eq!(parsed.event_type(), expected_type);
            assert_eq!(parsed.request_id(), req);
            assert_eq!(serde_json::to_value(&parsed).unwrap(), raw);
        }
    }

    #[test]
    fn roundtrips_results_and_git_summary_and_values() {
        let ok_res = CommanderResult::Ok {
            request_id: "req-1".into(),
            command: "projects.list".into(),
            value: CommanderValue::Projects { projects: vec![] },
        };
        let ok_json = serde_json::to_value(&ok_res).unwrap();
        assert_eq!(
            ok_json,
            json!({
                "ok": true,
                "command": "projects.list",
                "requestId": "req-1",
                "value": { "projects": [] }
            })
        );
        assert_eq!(
            serde_json::from_value::<CommanderResult>(ok_json).unwrap(),
            ok_res
        );

        let err_res = CommanderResult::Err {
            request_id: "req-2".into(),
            command: None,
            error: CommanderErrorPayload {
                code: "INVALID_COMMAND".into(),
                message: "bad".into(),
                details: None,
            },
        };
        let err_json = serde_json::to_value(&err_res).unwrap();
        assert_eq!(
            err_json,
            json!({
                "ok": false,
                "requestId": "req-2",
                "error": { "code": "INVALID_COMMAND", "message": "bad" }
            })
        );
        assert_eq!(
            serde_json::from_value::<CommanderResult>(err_json).unwrap(),
            err_res
        );

        let unavailable = CommanderGitSummary::Unavailable;
        assert_eq!(
            serde_json::to_value(&unavailable).unwrap(),
            json!({ "available": false })
        );
        assert_eq!(
            serde_json::from_value::<CommanderGitSummary>(json!({ "available": false })).unwrap(),
            unavailable
        );

        let available = CommanderGitSummary::Available {
            branch: Some("main".into()),
            files: vec![CommanderGitFileChange {
                path: "Cargo.toml".into(),
                added: Some(12),
                removed: None,
                untracked: true,
            }],
            truncated: false,
        };
        let avail_json = serde_json::to_value(&available).unwrap();
        assert_eq!(
            serde_json::from_value::<CommanderGitSummary>(avail_json).unwrap(),
            available
        );

        let page_json = json!({ "messages": [], "nextAfterOrdinal": null });
        let page: CommanderValue = serde_json::from_value(page_json.clone()).unwrap();
        assert!(matches!(page, CommanderValue::MessagesPage { .. }));
        assert_eq!(serde_json::to_value(&page).unwrap(), page_json);

        let plain_msgs_json = json!({ "messages": [] });
        let plain_msgs: CommanderValue = serde_json::from_value(plain_msgs_json.clone()).unwrap();
        assert!(matches!(plain_msgs, CommanderValue::Messages { .. }));
        assert_eq!(serde_json::to_value(&plain_msgs).unwrap(), plain_msgs_json);

        let ok_val: CommanderValue =
            serde_json::from_value(json!({ "ok": true, "message": "done" })).unwrap();
        assert!(matches!(ok_val, CommanderValue::Ok { ok: true, .. }));
        assert!(
            serde_json::from_value::<CommanderValue>(json!({ "ok": false, "message": "bad" }))
                .is_err()
        );
    }

    #[test]
    fn parses_and_roundtrips_all_51_commander_commands() {
        let commands = vec![
            json!({ "type": "help", "topic": "turns" }),
            json!({ "type": "projects.list" }),
            json!({ "type": "projects.create", "rootPath": "/repo", "name": "demo", "objective": "", "githubRepo": "owner/repo", "pstackEnabled": true }),
            json!({ "type": "projects.get", "projectId": "p1" }),
            json!({ "type": "projects.delete", "projectId": "p1" }),
            json!({ "type": "projects.doctor", "projectId": "p1" }),
            json!({ "type": "projects.update", "projectId": "p1", "pstackEnabled": true }),
            json!({ "type": "projects.issues", "projectId": "p1" }),
            json!({ "type": "projects.repositories" }),
            json!({ "type": "projects.inspect", "rootPath": "/repo" }),
            json!({ "type": "projects.clone", "githubRepo": "owner/repo", "rootPath": "/repo" }),
            json!({ "type": "tasks.list", "projectId": "p1", "status": "active", "archived": false, "unreadOnly": true }),
            json!({ "type": "tasks.create", "projectId": "p1", "title": "Fix bug", "permissionProfile": "workspace-write", "pinnedPath": null, "kind": "standard" }),
            json!({ "type": "tasks.get", "taskId": "t1" }),
            json!({ "type": "tasks.archive", "taskId": "t1", "archived": true }),
            json!({ "type": "tasks.delete", "taskId": "t1" }),
            json!({ "type": "tasks.usage", "taskId": "t1" }),
            json!({ "type": "tasks.overview", "taskId": "t1" }),
            json!({ "type": "tasks.diff", "taskId": "t1", "path": "src/main.rs" }),
            json!({ "type": "tasks.update", "taskId": "t1", "unread": true, "pinnedPath": "docs/spec.md" }),
            json!({ "type": "tasks.worktree.create", "taskId": "t1", "baseBranch": "main" }),
            json!({ "type": "tasks.worktree.status", "taskId": "t1" }),
            json!({ "type": "tasks.worktree.remove", "taskId": "t1", "dryRun": true }),
            json!({ "type": "history.get", "taskId": "t1", "afterOrdinal": 0, "limit": 50 }),
            json!({ "type": "history.search", "projectId": "p1", "query": "lease", "limit": 10 }),
            json!({ "type": "events.get", "taskId": "t1", "afterSequence": 5, "requestId": "req-1", "limit": 100 }),
            json!({ "type": "summaries.get", "scope": { "kind": "project", "id": "p1" } }),
            json!({ "type": "summaries.refresh", "scope": { "kind": "task", "id": "t1" } }),
            json!({ "type": "handoffs.prepare", "taskId": "t1", "currentRequest": "continue", "maxChars": 4000 }),
            json!({ "type": "recall.prepare", "taskId": "t1", "scope": "project", "days": 7, "query": "auth", "maxChars": 8000 }),
            json!({ "type": "providers.list" }),
            json!({ "type": "providers.probe", "provider": "codex" }),
            json!({ "type": "providers.configure", "provider": "claude", "executable": null }),
            json!({ "type": "providers.usage", "provider": "antigravity", "cacheOnly": true }),
            json!({ "type": "turns.start", "taskId": "t1", "provider": "codex", "model": "gpt-5", "reasoningEffort": "high", "prompt": "go", "recallHandoffId": "h1" }),
            json!({ "type": "turns.continue", "taskId": "t1", "provider": "claude", "reasoningEffort": "max" }),
            json!({ "type": "turns.resume", "taskId": "t1", "sourceTurnId": "u1", "provider": "codex", "prompt": "resume" }),
            json!({ "type": "turns.handoff", "sourceTurnId": "u1", "provider": "claude", "prompt": "take over" }),
            json!({ "type": "turns.stop", "turnId": "u1" }),
            json!({ "type": "approvals.list", "taskId": "t1" }),
            json!({ "type": "approvals.answer", "approvalId": "a1", "answer": "allow-thread" }),
            json!({ "type": "turns.reconcile", "turnId": "u1", "resolution": "not-delivered", "evidence": "no provider log" }),
            json!({ "type": "panels.run", "projectId": "p1", "prompt": "compare", "providers": ["codex", "claude"], "judgeProvider": "antigravity", "useWorktrees": true, "baseBranch": "main" }),
            json!({ "type": "workflows.plan", "githubIssue": { "repo": "owner/repo", "number": 42 }, "projectId": "p1", "title": "Plan", "objective": "", "kind": "bug", "tier": 3, "planners": [{ "provider": "codex" }], "pstack": true, "useWorktrees": true }),
            json!({ "type": "workflows.implement", "taskId": "t1", "planTurnId": "u1", "implementer": { "provider": "claude", "model": "opus" }, "allowWorkspaceWrite": true, "fallbacks": [{ "provider": "codex" }] }),
            json!({ "type": "workflows.verify", "taskId": "t1", "verifier": { "provider": "codex" } }),
            json!({ "type": "workflows.synthesize", "taskId": "t1", "judge": { "provider": "antigravity" } }),
            json!({ "type": "panels.get", "panelId": "pan-1" }),
            json!({ "type": "panels.list", "projectId": "p1" }),
            json!({ "type": "artifacts.list", "taskId": "t1", "turnId": "u1" }),
            json!({ "type": "decisions.get", "taskId": "t1" }),
        ];

        assert_eq!(commands.len(), 51);
        let mut seen = HashSet::new();
        for raw in commands {
            let expected_type = raw["type"].as_str().unwrap().to_owned();
            assert!(
                seen.insert(expected_type.clone()),
                "duplicate command {expected_type}"
            );
            let parsed = parse_commander_command(raw.clone()).unwrap_or_else(|e| {
                panic!("failed to parse {expected_type}: {e}");
            });
            assert_eq!(parsed.command_type(), expected_type);
            let serialized = serde_json::to_value(&parsed).unwrap();
            assert_eq!(serialized, raw, "round-trip mismatch for {expected_type}");
            let reparsed: CommanderCommand = serde_json::from_value(serialized).unwrap();
            assert_eq!(reparsed, parsed);
        }
        assert_eq!(seen.len(), 51);
    }
}
