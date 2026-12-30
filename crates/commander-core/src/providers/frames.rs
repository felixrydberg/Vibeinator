use super::subagents::{identifier, Tracker};
use super::*;
use crate::credentials::StreamingCredentialRedactor;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use TurnResultStatus::{Error, Success};

#[derive(Default)]
pub(super) struct Stream {
    pub session: Option<String>,
    pub terminal: Option<(TurnResultStatus, Option<ProviderUsageTotals>)>,
    pub quota: bool,
    /// The last line of an Antigravity reply that is not blank.
    last_line: String,
    pub approval: Option<String>,
    /// Lines for the provider's stdin.
    pub out: Vec<Value>,
    /// Requests the provider withdrew before Commander answered.
    pub withdrawn: Vec<String>,
    /// Files in each Codex change. Its permission request names only the item.
    pub files: HashMap<String, Vec<String>>,
    /// The prompt was handed to the provider.
    pub prompted: bool,
    /// The provider refused the session, model, or prompt before starting a turn.
    pub rejected: bool,
    /// The last model and effort the provider reported for this turn.
    route: (Option<String>, Option<ProviderReasoningEffort>),
    /// Commander declined a request and the provider has said nothing since.
    pub declined: bool,
    turn: String,
    usage_base: Option<[u64; 4]>,
    usage: Option<ProviderUsageTotals>,
    agents: Tracker,
    by_item: HashMap<String, String>,
    /// The kind and state each Antigravity tool call last reported. Updates may omit both.
    calls: HashMap<String, (String, ActivityState)>,
    started: HashSet<String>,
    completed: HashSet<String>,
    emitted: HashSet<String>,
    active: String,
    next: u64,
    redactor: StreamingCredentialRedactor,
    last_part: Option<String>,
}

fn part_id(provider: ProviderId, id: &str) -> String {
    format!(
        "{provider}:{}",
        &hex::encode(Sha256::digest(id.as_bytes()))[..20]
    )
}

fn running() -> ProviderEvent {
    ProviderEvent::Status {
        status: TurnStatus::Running,
        message: None,
    }
}

fn tool(name: &str, state: ActivityState) -> ProviderEvent {
    let name = name.to_ascii_lowercase();
    let matches = |list: &[&str]| list.iter().any(|needle| name.contains(needle));
    let kind = if matches(&["command", "terminal", "shell"]) {
        ActivityKind::Command
    } else if matches(&["file", "edit", "write", "patch"]) {
        ActivityKind::File
    } else if matches(&["search", "grep", "glob"]) {
        ActivityKind::Search
    } else {
        ActivityKind::Other
    };
    ProviderEvent::Tool {
        kind,
        state,
        target: None,
    }
}

fn claude_usage(v: &Value) -> Option<ProviderUsageTotals> {
    let mut usage = parse_usage_totals(v)?;
    let count = |key: &str| v.get(key).map_or(Some(0), Value::as_u64);
    if let (Some(input), Some(read), Some(written)) = (
        usage.input_tokens,
        count("cache_read_input_tokens"),
        count("cache_creation_input_tokens"),
    ) {
        let total = input.saturating_add(read).saturating_add(written);
        if total <= MAX_SAFE_INTEGER {
            usage.input_tokens = Some(total);
            if v.get("cache_read_input_tokens").is_some() {
                usage.cached_input_tokens = Some(read)
            }
        }
    }
    Some(usage)
}
fn claude_quota(v: &Value) -> bool {
    [&v["error"], &v["result"]["error"]].iter().any(|err| {
        ["type", "code"]
            .iter()
            .any(|&k| matches!(string(&err[k]), "quota_exceeded" | "usage_limit_reached"))
    }) || (v["type"] == "rate_limit_event" && v["rate_limit_info"]["status"] == "rejected")
}
fn agy_quota(v: &Value) -> bool {
    let field = |keys: &[&str]| {
        keys.iter()
            .find_map(|&k| v.get(k).filter(|x| !x.is_null()))
            .unwrap_or(&Value::Null)
    };
    let status = field(&["status", "canonical_status", "canonicalStatus"]);
    let code = field(&["code", "grpc_code", "http_code"]);
    status == "QUOTA_EXHAUSTED"
        || (v["retryable"] == false && (code == "RESOURCE_EXHAUSTED" || code == 429))
}
fn agy_stderr_quota(line: &str) -> bool {
    line.split_once("AGY_ERROR:")
        .and_then(|(_, data)| serde_json::from_str(data.trim()).ok())
        .is_some_and(|v| agy_quota(&v))
}
fn codex_usage(v: &Value) -> [u64; 4] {
    [
        "inputTokens",
        "cachedInputTokens",
        "outputTokens",
        "totalTokens",
    ]
    .map(|k| v[k].as_u64().unwrap_or(0))
}
/// An effort a provider reported. `None` inside means none, or one Commander has no name for.
type ReportedEffort = Option<Option<ProviderReasoningEffort>>;

/// A field the provider left out says nothing, so it is not the same as a null one.
fn reported_effort(field: Option<&Value>) -> ReportedEffort {
    field.map(|v| v.as_str().and_then(|s| s.parse().ok()))
}

/// The current value of one Antigravity session option.
fn option<'a>(update: &'a Value, id: &str) -> Option<&'a Value> {
    array(&update["configOptions"])
        .iter()
        .find(|o| o["id"] == id)
        .map(|o| &o["currentValue"])
}

/// Antigravity's effort is usually part of the model's name, else its own option.
fn agy_effort(model: &Value, options: &Value) -> ReportedEffort {
    model
        .as_str()
        .and_then(|m| effort_model(m).1)
        .map(Some)
        .or_else(|| reported_effort(option(options, "thought_level")))
}

impl Stream {
    /// Reports the route when the provider says it changed. Unsaid parts keep their last value.
    fn using(&mut self, model: &Value, effort: ReportedEffort, events: &mut Vec<ProviderEvent>) {
        let model = model
            .as_str()
            .filter(|m| is_provider_model_id(m) && redact(m) == *m)
            .map(str::to_owned)
            .or_else(|| self.route.0.clone());
        let route = (model, effort.unwrap_or(self.route.1));
        if route != self.route {
            self.route = route;
            events.push(ProviderEvent::Route {
                model: self.route.0.clone(),
                reasoning_effort: self.route.1,
            })
        }
    }

    /// Queues the first lines a provider needs.
    pub fn open(&mut self, input: &RunProviderInput) {
        // Answered before the turn runs. A CLI that does not know it replies with an error.
        if input.provider == Claude {
            self.out.push(
                json!({"type":"control_request","request_id":"commander-settings",
                "request":{"subtype":"get_settings"}}),
            );
        }
        self.out.push(match input.provider {
            Claude => {
                self.prompted = true;
                json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":input.prompt}]}})
            }
            Codex => json!({"id":1,"method":"initialize","params":{
                "clientInfo":{"name":"commander","title":"Commander","version":"1.0.0"},
                "capabilities":{"experimentalApi":false,"requestAttestation":false,"optOutNotificationMethods":[
                    "item/commandExecution/outputDelta","item/fileChange/outputDelta","turn/diff/updated"]}}}),
            Antigravity => json!({"jsonrpc":"2.0","id":1,"method":"initialize",
                "params":{"protocolVersion":1,"clientCapabilities":{}}}),
        })
    }

    pub fn frame(
        &mut self,
        input: &RunProviderInput,
        v: &Value,
        emit: &mut Emit<'_>,
    ) -> Result<(), ()> {
        let mut events = vec![];
        let requested;
        let native_session = match input.provider {
            Codex if v["method"].is_null() && v["id"] == 2 && v["error"].is_null() => {
                Some(&v["result"]["thread"]["id"])
            }
            Claude
                if v["parent_tool_use_id"].is_null()
                    && v["type"] == "system"
                    && v["subtype"] == "init" =>
            {
                Some(&v["session_id"])
            }
            Antigravity if v["method"].is_null() && v["id"] == 2 && v["error"].is_null() => {
                // Resuming may confirm the requested session without repeating its ID.
                let id = &v["result"]["sessionId"];
                requested = json!(input.session_id);
                Some(if id.is_null() { &requested } else { id })
            }
            _ => None,
        };
        if let Some(session) = native_session {
            let id = string(session);
            if !identifier(id)
                || input.session_id.as_ref().is_some_and(|s| s != id)
                || self.session.as_ref().is_some_and(|s| s != id)
            {
                return Err(());
            }
            if self.session.is_none() {
                self.session = Some(id.into());
                events.push(ProviderEvent::Session {
                    session_id: id.into(),
                });
            }
        }
        let terminal = match input.provider {
            Codex => self.codex(input, v, &mut events),
            Claude => {
                let terminal = if v["parent_tool_use_id"].is_null() {
                    self.claude(v, &mut events)
                } else {
                    None
                };
                self.agents.claude(v, &mut events);
                terminal
            }
            Antigravity => self.antigravity(input, v, &mut events),
        };
        if let Some((status, usage)) = terminal {
            if self
                .terminal
                .as_ref()
                .is_some_and(|(prev, _)| *prev != status)
            {
                return Err(());
            }
            self.terminal = Some((status, usage));
        }
        for mut event in events {
            if let ProviderEvent::TextDelta {
                ref mut text,
                ref part_id,
            } = event
            {
                self.last_part = part_id.clone();
                *text = self.redactor.write(text);
                if text.is_empty() {
                    continue;
                }
            }
            if let ProviderEvent::Approval { ref message, .. } = event {
                self.approval = Some(message.clone())
            }
            emit(event).map_err(|_| ())?;
        }
        Ok(())
    }

    pub fn finish(
        &mut self,
        provider: ProviderId,
        stderr: &str,
        emit: &mut Emit<'_>,
    ) -> Result<(), String> {
        let text = self.redactor.flush();
        if !text.is_empty() {
            emit(ProviderEvent::TextDelta {
                text,
                part_id: self.last_part.take(),
            })?
        }
        if provider == Antigravity {
            self.quota |= stderr.lines().any(agy_stderr_quota)
        }
        static APPROVAL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)approval\s+required|requires?\s+(?:user\s+)?approval|waiting\s+for\s+approval|soft[- ]den(?:y|ied)|permission\s+(?:denied|required)|missing\s+permission\s+rule").unwrap()
        });
        // Codex and Antigravity report every refusal as a request or a failed tool.
        if provider == Claude
            && self.approval.is_none()
            && stderr.lines().any(|s| APPROVAL.is_match(s))
        {
            let message =
                "Provider requested an approval that Commander cannot answer in headless mode."
                    .to_string();
            self.approval = Some(message.clone());
            emit(ProviderEvent::Approval {
                state: ApprovalState::Denied,
                message,
                tool: None,
            })?
        }
        Ok(())
    }

    fn start(&mut self, id: &str, events: &mut Vec<ProviderEvent>) {
        if self.started.insert(id.into()) {
            events.push(ProviderEvent::TextPart {
                part_id: id.into(),
                state: TextPartState::Started,
            })
        }
    }
    fn complete(&mut self, id: &str, events: &mut Vec<ProviderEvent>) {
        if self.started.contains(id) && self.completed.insert(id.into()) {
            events.push(ProviderEvent::TextPart {
                part_id: id.into(),
                state: TextPartState::Completed,
            })
        }
    }

    /// Remembers a Claude tool's name, because its result carries only the ID.
    fn name(&mut self, block: &Value) {
        self.by_item
            .insert(string(&block["id"]).into(), string(&block["name"]).into());
    }

    fn reject(&mut self) -> Option<(TurnResultStatus, Option<ProviderUsageTotals>)> {
        self.rejected = true;
        Some((Error, None))
    }

    fn codex(
        &mut self,
        input: &RunProviderInput,
        v: &Value,
        events: &mut Vec<ProviderEvent>,
    ) -> Option<(TurnResultStatus, Option<ProviderUsageTotals>)> {
        let method = string(&v["method"]);
        let p = &v["params"];
        if method.is_empty() {
            if !v["error"].is_null() {
                return self.reject();
            }
            match v["id"].as_u64() {
                Some(1) => {
                    let mut params = json!({
                        "cwd": input.cwd,
                        "approvalPolicy": if input.interactive {"on-request"} else {"never"},
                        "approvalsReviewer": if auto(input) {"auto_review"} else {"user"},
                        "sandbox": if write_access(input) {"workspace-write"} else {"read-only"},
                    });
                    if let Some(model) = &input.model {
                        params["model"] = json!(model)
                    }
                    let method = if let Some(session) = &input.session_id {
                        params["threadId"] = json!(session);
                        params["excludeTurns"] = json!(true);
                        "thread/resume"
                    } else {
                        "thread/start"
                    };
                    self.out.extend([
                        json!({"method":"initialized"}),
                        json!({"id":2,"method":method,"params":params}),
                    ])
                }
                Some(2) => {
                    let r = &v["result"];
                    // The thread's default says nothing about a turn that asks for its own.
                    let effort = reported_effort(r.get("reasoningEffort"))
                        .filter(|_| input.reasoning_effort.is_none());
                    self.using(&r["model"], effort, events);
                    let mut params = json!({"threadId":self.session,"input":[{"type":"text","text":input.prompt}]});
                    if let Some(effort) = input.reasoning_effort {
                        params["effort"] = json!(effort)
                    }
                    self.prompted = true;
                    self.out
                        .push(json!({"id":3,"method":"turn/start","params":params}))
                }
                Some(3) => self.turn = string(&v["result"]["turn"]["id"]).into(),
                _ => (),
            }
            return None;
        }
        if method == "serverRequest/resolved" {
            self.withdrawn.push(p["requestId"].to_string());
            return None;
        }
        let item = &p["item"];
        let ty = string(&item["type"]);
        let id = string(&item["id"]);
        let started = method == "item/started";
        if started && ty == "fileChange" {
            let paths = array(&item["changes"]).iter().flat_map(|c| {
                [&c["path"], &c["kind"]["move_path"]]
                    .into_iter()
                    .filter_map(|p| p.as_str().map(str::to_owned))
            });
            self.files.insert(id.into(), paths.collect());
        }
        if p["threadId"].as_str() != self.session.as_deref() {
            if method == "item/completed" && ty == "agentMessage" {
                self.agents
                    .codex_reply(string(&p["threadId"]), item, events)
            }
            return None;
        }
        match method {
            "model/rerouted" => self.using(&p["toModel"], None, events),
            "thread/settings/updated" => {
                let settings = &p["threadSettings"];
                self.using(
                    &settings["model"],
                    reported_effort(settings.get("effort")),
                    events,
                )
            }
            "turn/started" => {
                self.turn = string(&p["turn"]["id"]).into();
                events.push(running())
            }
            // The first report after a resume repeats the previous turn.
            "thread/tokenUsage/updated" if p["turnId"] == self.turn.as_str() => {
                let total = codex_usage(&p["tokenUsage"]["total"]);
                let last = codex_usage(&p["tokenUsage"]["last"]);
                let base = *self.usage_base.get_or_insert_with(|| {
                    std::array::from_fn(|i| total[i].saturating_sub(last[i]))
                });
                let [input, cached, output, all] =
                    std::array::from_fn(|i| total[i].saturating_sub(base[i]));
                self.usage = parse_usage_totals(&json!({"inputTokens":input,
                    "cachedInputTokens":cached,"outputTokens":output,"totalTokens":all}));
            }
            "turn/completed" => {
                let turn = &p["turn"];
                self.quota |= turn["error"]["codexErrorInfo"] == "usageLimitExceeded";
                return Some(if turn["status"] == "completed" {
                    (Success, self.usage.clone())
                } else {
                    (Error, None)
                });
            }
            "error" => {
                self.quota |= p["error"]["codexErrorInfo"] == "usageLimitExceeded";
                if p["willRetry"] != true {
                    return Some((Error, None));
                }
            }
            "item/agentMessage/delta" => {
                let id = string(&p["itemId"]);
                let text = string(&p["delta"]);
                self.by_item.entry(id.into()).or_default().push_str(text);
                self.codex_text(id, text, events)
            }
            "item/started" | "item/completed" if ty == "agentMessage" => {
                let part = part_id(Codex, id);
                if started {
                    self.start(&part, events)
                } else {
                    let sent = self.by_item.remove(id).unwrap_or_default();
                    let text = string(&item["text"]);
                    let rest = text.strip_prefix(sent.as_str()).unwrap_or_default();
                    self.codex_text(id, rest, events);
                    self.complete(&part, events)
                }
            }
            "item/started" | "item/completed" if ty == "subAgentActivity" => {
                self.agents.codex_activity(item, events)
            }
            "item/started" | "item/completed" if ty != "userMessage" => {
                let state = if started {
                    ActivityState::Started
                } else if matches!(string(&item["status"]), "failed" | "declined") {
                    ActivityState::Failed
                } else {
                    ActivityState::Completed
                };
                events.extend([running(), tool(ty, state)]);
                if ty == "collabAgentToolCall" {
                    self.agents.codex(item, events)
                }
            }
            _ => (),
        }
        None
    }

    fn codex_text(&mut self, id: &str, text: &str, events: &mut Vec<ProviderEvent>) {
        if text.is_empty() {
            return;
        }
        let part = part_id(Codex, id);
        self.start(&part, events);
        events.extend([
            running(),
            ProviderEvent::TextDelta {
                text: text.into(),
                part_id: Some(part),
            },
        ])
    }

    fn claude(
        &mut self,
        v: &Value,
        events: &mut Vec<ProviderEvent>,
    ) -> Option<(TurnResultStatus, Option<ProviderUsageTotals>)> {
        if self.active.is_empty() {
            self.active = "claude-message-0".into()
        }
        let kind = string(&v["type"]);
        match kind {
            "control_response" if v["response"]["request_id"] == "commander-settings" => {
                let applied = &v["response"]["response"]["applied"];
                self.using(
                    &applied["model"],
                    reported_effort(applied.get("effort")),
                    events,
                )
            }
            "control_cancel_request" => self.withdrawn.push(requests::key(Claude, v)),
            "stream_event" => {
                let e = &v["event"];
                let part = part_id(Claude, &self.active);
                match string(&e["type"]) {
                    "message_start" => {
                        self.active = match string(&e["message"]["id"]) {
                            "" => {
                                self.next += 1;
                                format!("claude-message-{}", self.next)
                            }
                            id => id.to_owned(),
                        }
                    }
                    "message_stop" => self.complete(&part, events),
                    "content_block_delta" if e["delta"]["type"] == "text_delta" => {
                        if let Some(text) = e["delta"]["text"].as_str() {
                            self.emitted.insert(self.active.clone());
                            events.push(running());
                            self.start(&part, events);
                            events.push(ProviderEvent::TextDelta {
                                text: text.into(),
                                part_id: Some(part),
                            })
                        }
                    }
                    "content_block_start" if e["content_block"]["type"] == "tool_use" => {
                        self.emitted.insert(self.active.clone());
                        let b = &e["content_block"];
                        self.name(b);
                        events.extend([running(), tool(string(&b["name"]), ActivityState::Started)])
                    }
                    _ => (),
                }
            }
            "user" => {
                for b in array(&v["message"]["content"]) {
                    if b["type"] == "tool_result" {
                        let name = self.by_item.get(string(&b["tool_use_id"]));
                        events.push(tool(
                            name.map_or("", String::as_str),
                            if b["is_error"] == true {
                                ActivityState::Failed
                            } else {
                                ActivityState::Completed
                            },
                        ))
                    }
                }
            }
            "assistant" => {
                self.using(&v["message"]["model"], None, events);
                let id = match string(&v["message"]["id"]) {
                    "" => &self.active,
                    s => s,
                };
                let part = part_id(Claude, id);
                if self.emitted.insert(id.to_owned()) {
                    for b in array(&v["message"]["content"]) {
                        if b["type"] == "text" && b["text"].is_string() {
                            self.start(&part, events);
                            events.extend([
                                running(),
                                ProviderEvent::TextDelta {
                                    text: string(&b["text"]).to_owned(),
                                    part_id: Some(part.clone()),
                                },
                            ])
                        } else if b["type"] == "tool_use" {
                            self.name(b);
                            events.extend([
                                running(),
                                tool(string(&b["name"]), ActivityState::Started),
                            ])
                        }
                    }
                }
                self.complete(&part, events)
            }
            "rate_limit_event" => self.quota |= claude_quota(v),
            "result" | "error" => {
                self.quota |= claude_quota(v);
                let ok = kind == "result" && v["subtype"] == "success" && v["is_error"] != true;
                return Some((if ok { Success } else { Error }, claude_usage(&v["usage"])));
            }
            _ => (),
        }
        None
    }

    fn antigravity(
        &mut self,
        input: &RunProviderInput,
        v: &Value,
        events: &mut Vec<ProviderEvent>,
    ) -> Option<(TurnResultStatus, Option<ProviderUsageTotals>)> {
        if v["method"].is_null() {
            let error = &v["error"];
            let step = v["id"].as_u64();
            if !error.is_null() {
                self.quota |= agy_quota(error) || agy_quota(&error["data"]);
                return if self.prompted {
                    Some((Error, None))
                } else {
                    self.reject()
                };
            }
            // The current model is from before a requested one is set.
            if step == Some(2) && input.model.is_none() {
                let r = &v["result"];
                let model = &r["models"]["currentModelId"];
                self.using(model, agy_effort(model, r), events);
            }
            let session = &self.session;
            let (id, method, params) = match step {
                Some(1) => {
                    let mut params = json!({"cwd":input.cwd,"mcpServers":[]});
                    let method = if let Some(session) = &input.session_id {
                        params["sessionId"] = json!(session);
                        "session/resume"
                    } else {
                        "session/new"
                    };
                    (2, method, params)
                }
                Some(2) => {
                    let mode = if auto(input) {
                        "auto"
                    } else if write_access(input) {
                        "accept-edits"
                    } else {
                        "plan"
                    };
                    (
                        3,
                        "session/set_mode",
                        json!({"sessionId":session,"modeId":mode}),
                    )
                }
                Some(3) if input.model.is_some() => (
                    4,
                    "session/set_model",
                    json!({"sessionId":session,"modelId":input.model}),
                ),
                Some(3 | 4) => {
                    self.prompted = true;
                    let mut prompt = input.prompt.clone();
                    // A declined command ends Antigravity's turn, and nobody can allow one here.
                    if !input.interactive {
                        prompt.push_str("\n\nDo not run shell or terminal commands: they are declined and end your turn. Read, list and search files with your file tools.");
                    }
                    (
                        5,
                        "session/prompt",
                        json!({"sessionId":session,"prompt":[{"type":"text","text":prompt}]}),
                    )
                }
                Some(5) => {
                    let r = &v["result"];
                    let count = |k: &str| r["usage"][k].as_u64().unwrap_or(0);
                    let cached = count("cachedReadTokens");
                    let usage = r["usage"].is_object().then(|| {
                        json!({
                            "inputTokens": count("inputTokens") + cached + count("cachedWriteTokens"),
                            "cachedInputTokens": cached,
                            "outputTokens": r["usage"]["outputTokens"],
                            "thinkingTokens": r["usage"]["thoughtTokens"],
                            "totalTokens": r["usage"]["totalTokens"],
                        })
                    });
                    // Antigravity ends a reply with its spent-quota notice and then succeeds.
                    self.quota |= self
                        .last_line
                        .trim_start()
                        .starts_with("\u{26a0} Individual quota reached");
                    // A hidden turn that stops at a refusal has only announced what it would do.
                    let cut_off = self.declined && !input.interactive;
                    let status = if r["stopReason"] == "end_turn" && !cut_off && !self.quota {
                        Success
                    } else {
                        Error
                    };
                    return Some((status, usage.as_ref().and_then(parse_usage_totals)));
                }
                _ => return None,
            };
            self.out
                .push(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}));
            return None;
        }
        let update = &v["params"]["update"];
        if v["method"] != "session/update"
            || !self.prompted
            || v["params"]["sessionId"].as_str() != self.session.as_deref()
        {
            return None;
        }
        match string(&update["sessionUpdate"]) {
            "config_option_update" => {
                let model = option(update, "model").unwrap_or(&Value::Null);
                self.using(model, agy_effort(model, update), events)
            }
            "agent_message_chunk" => {
                if let Some(text) = update["content"]["text"].as_str().filter(|t| !t.is_empty()) {
                    self.declined = false;
                    self.last_line.push_str(text);
                    if let Some(end) = self.last_line.trim_end().rfind('\n') {
                        self.last_line.drain(..=end);
                    }
                    events.extend([
                        running(),
                        ProviderEvent::TextDelta {
                            text: text.into(),
                            part_id: None,
                        },
                    ])
                }
            }
            "tool_call" | "tool_call_update" => {
                let id = string(&update["toolCallId"]);
                let last = self.calls.get(id);
                let state = match (update["status"].as_str(), last) {
                    (Some("completed"), _) => ActivityState::Completed,
                    (Some("failed"), _) => ActivityState::Failed,
                    (None, Some((_, state))) => *state,
                    _ => ActivityState::Started,
                };
                let kind = match (update["kind"].as_str(), last) {
                    (None, Some((kind, _))) => kind.clone(),
                    (kind, _) => kind.unwrap_or_default().to_owned(),
                };
                if last.is_none_or(|(_, last)| *last != state) {
                    let name = match kind.as_str() {
                        "execute" => "command",
                        "delete" | "move" => "file",
                        kind => kind,
                    };
                    events.extend([running(), tool(name, state)])
                }
                self.calls.insert(id.into(), (kind, state));
            }
            _ => (),
        }
        None
    }
}
