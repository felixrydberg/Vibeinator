use super::subagents::{identifier, safe_text, Tracker};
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
    pub approval: Option<String>,
    agents: Tracker,
    by_item: HashMap<String, String>,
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
fn agy_quota(line: &str) -> bool {
    let Some((_, data)) = line.split_once("AGY_ERROR:") else {
        return false;
    };
    let Ok(v) = serde_json::from_str::<Value>(data.trim()) else {
        return false;
    };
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

impl Stream {
    pub fn frame(
        &mut self,
        input: &RunProviderInput,
        v: &Value,
        emit: &mut Emit<'_>,
    ) -> Result<(), ()> {
        let mut events = vec![];
        let native_session = match input.provider {
            Codex if v["type"] == "thread.started" => Some(&v["thread_id"]),
            Claude
                if v["parent_tool_use_id"].is_null()
                    && v["type"] == "system"
                    && v["subtype"] == "init" =>
            {
                Some(&v["session_id"])
            }
            Antigravity if v["event"] == "init" => Some(&v["conversation_id"]),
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
            Codex => self.codex(v, &mut events),
            Claude => {
                let terminal = if v["parent_tool_use_id"].is_null() {
                    self.claude(v, &mut events)
                } else {
                    None
                };
                self.agents.claude(v, &mut events);
                terminal
            }
            Antigravity => self.antigravity(v, &mut events),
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
            self.quota |= stderr.lines().any(agy_quota)
        }
        static APPROVAL: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)approval\s+required|requires?\s+(?:user\s+)?approval|waiting\s+for\s+approval|soft[- ]den(?:y|ied)|permission\s+(?:denied|required)|missing\s+permission\s+rule").unwrap()
        });
        if self.approval.is_none() && stderr.lines().any(|s| APPROVAL.is_match(s)) {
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

    fn codex(
        &mut self,
        v: &Value,
        events: &mut Vec<ProviderEvent>,
    ) -> Option<(TurnResultStatus, Option<ProviderUsageTotals>)> {
        let kind = string(&v["type"]);
        match kind {
            "turn.started" => events.push(running()),
            "turn.completed" => return Some((Success, parse_usage_totals(&v["usage"]))),
            "turn.failed" | "error" => {
                self.quota |= v["codexErrorInfo"] == "gatewaySpendLimitExceeded"
                    || v["error"]["codexErrorInfo"] == "gatewaySpendLimitExceeded"
                    || v["error"]["type"] == "usage_limit_reached";
                return Some((Error, None));
            }
            "item.started" | "item.updated" | "item.completed" if v["item"].is_object() => {
                let item = &v["item"];
                let ty = string(&item["type"]);
                if ty == "agent_message" {
                    let id = string(&item["id"]);
                    let part = (!id.is_empty()).then(|| part_id(Codex, id));
                    let text = item["text"]
                        .as_str()
                        .map(|current| {
                            let prev = self
                                .by_item
                                .insert(id.to_owned(), current.to_owned())
                                .unwrap_or_default();
                            current.strip_prefix(&prev).unwrap_or(current)
                        })
                        .unwrap_or_default();
                    if kind == "item.started" || !text.is_empty() {
                        if let Some(p) = &part {
                            self.start(p, events)
                        }
                    }
                    if !text.is_empty() {
                        events.extend([
                            running(),
                            ProviderEvent::TextDelta {
                                text: text.into(),
                                part_id: part.clone(),
                            },
                        ])
                    }
                    if kind == "item.completed" {
                        if let Some(p) = part {
                            self.complete(&p, events)
                        }
                    }
                } else {
                    if kind != "item.updated" {
                        let state = if ty == "error" {
                            ActivityState::Failed
                        } else if kind == "item.started" {
                            ActivityState::Started
                        } else {
                            ActivityState::Completed
                        };
                        events.extend([running(), tool(ty, state)])
                    }
                    if ty == "collab_tool_call" {
                        self.agents.codex(item, events)
                    }
                }
            }
            _ => (),
        }
        None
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
                        events.extend([
                            running(),
                            tool(string(&e["content_block"]["name"]), ActivityState::Started),
                        ])
                    }
                    _ => (),
                }
            }
            "user" => {
                for b in array(&v["message"]["content"]) {
                    if b["type"] == "tool_result" {
                        events.push(tool(
                            "",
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
        v: &Value,
        events: &mut Vec<ProviderEvent>,
    ) -> Option<(TurnResultStatus, Option<ProviderUsageTotals>)> {
        let step = &v["step_update"];
        let kind = string(&v["event"]);
        let state = string(&step["state"]);
        if matches!(
            kind,
            "approval_request" | "permission_request" | "permission_denied"
        ) || (kind == "step_update"
            && matches!(state, "WAITING_FOR_APPROVAL" | "PERMISSION_DENIED"))
        {
            let source = if kind == "step_update" { step } else { v };
            let tool = source["tool_name"]
                .as_str()
                .or_else(|| source["tool"].as_str())
                .map(|s| safe_text(s, 128))
                .filter(|s| !s.is_empty());
            let mut message = safe_text(string(&source["message"]), 1000);
            if message.is_empty() {
                message =
                    "Provider requested an approval that Commander cannot answer in headless mode."
                        .into()
            }
            events.push(ProviderEvent::Approval {
                state: if kind == "permission_denied" || state == "PERMISSION_DENIED" {
                    ApprovalState::Denied
                } else {
                    ApprovalState::Required
                },
                message,
                tool,
            })
        } else if kind == "step_update" {
            if step["step_type"] == "agent_response" {
                if let Some(text) = step["text_delta"].as_str() {
                    events.extend([
                        running(),
                        ProviderEvent::TextDelta {
                            text: text.into(),
                            part_id: None,
                        },
                    ])
                }
            } else if step["step_type"] == "tool" {
                let state = match state {
                    "DONE" => ActivityState::Completed,
                    "ERROR" => ActivityState::Failed,
                    _ => ActivityState::Started,
                };
                events.extend([running(), tool(string(&step["tool_name"]), state)])
            }
        } else if kind == "result" {
            let status = match string(&v["result"]["status"]) {
                "SUCCESS" => Success,
                "FAILED" | "ERROR" => Error,
                _ => return None,
            };
            return Some((status, parse_usage_totals(&v["result"]["usage"])));
        }
        None
    }
}
