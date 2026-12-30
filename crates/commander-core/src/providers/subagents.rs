use super::*;
use std::collections::{HashMap, HashSet};
use ProviderSubagentRole::{Assistant, User};

#[derive(Default)]
pub(super) struct Tracker {
    states: HashMap<String, ActivityState>,
    messages: HashSet<(String, ProviderSubagentRole, Option<String>, String)>,
    background: HashSet<String>,
}

pub(super) fn identifier(id: &str) -> bool {
    is_provider_subagent_id(id) && redact(id) == id
}
pub(super) fn safe_text(text: &str, limit: usize) -> String {
    let safe = redact(text);
    let s = safe.trim();
    if s.encode_utf16().count() <= limit {
        return s.to_owned();
    }
    let mut budget = limit - 1;
    let mut result = String::new();
    for c in s.chars() {
        if c.len_utf16() > budget {
            break;
        }
        budget -= c.len_utf16();
        result.push(c);
    }
    result.push('…');
    result
}

impl Tracker {
    fn update(
        &mut self,
        events: &mut Vec<ProviderEvent>,
        id: &str,
        state: ActivityState,
        label: &Value,
    ) {
        if self.states.insert(id.into(), state) == Some(state) {
            return;
        }
        let name = Some(safe_text(string(label), 128)).filter(|n| !n.is_empty());
        let id = id.to_owned();
        events.push(ProviderEvent::Subagent {
            agent: match state {
                ActivityState::Started => ProviderSubagent::Started { id, name },
                ActivityState::Completed => ProviderSubagent::Completed { id, name },
                ActivityState::Failed => ProviderSubagent::Failed { id, name },
            },
        });
    }
    fn message(
        &mut self,
        events: &mut Vec<ProviderEvent>,
        id: &str,
        role: ProviderSubagentRole,
        value: &str,
        key: &Value,
    ) {
        let text = safe_text(value, 4096);
        if !text.is_empty()
            && self.messages.insert((
                id.into(),
                role,
                key.as_str().map(str::to_owned),
                text.clone(),
            ))
        {
            events.push(ProviderEvent::Subagent {
                agent: ProviderSubagent::Message {
                    id: id.into(),
                    role,
                    text,
                },
            })
        }
    }
    pub(super) fn codex(&mut self, item: &Value, events: &mut Vec<ProviderEvent>) {
        let states = &item["agentsStates"];
        let mut receivers: Vec<_> = array(&item["receiverThreadIds"])
            .iter()
            .filter_map(Value::as_str)
            .collect();
        if let Some(obj) = states.as_object() {
            for id in obj.keys() {
                if !receivers.contains(&id.as_str()) {
                    receivers.push(id)
                }
            }
        }
        for &id in &receivers {
            if !identifier(id) || item["senderThreadId"] == id {
                continue;
            }
            let status = string(&states[id]["status"]);
            let tool = string(&item["tool"]);
            if status == "notFound" {
                continue;
            }
            if matches!(status, "running" | "pendingInit")
                || (status.is_empty() && tool == "spawnAgent")
            {
                self.update(events, id, ActivityState::Started, &Value::Null)
            }
            if receivers.len() == 1
                && matches!(
                    tool,
                    "spawnAgent" | "sendInput" | "sendMessage" | "followupTask"
                )
            {
                self.message(events, id, User, string(&item["prompt"]), &item["id"])
            }
            if status == "completed" {
                self.message(
                    events,
                    id,
                    Assistant,
                    string(&states[id]["message"]),
                    &Value::Null,
                );
                self.update(events, id, ActivityState::Completed, &Value::Null)
            } else if matches!(status, "errored" | "interrupted") {
                self.update(events, id, ActivityState::Failed, &Value::Null)
            }
        }
    }

    /// Newer Codex versions report a child by its thread instead of the parent's tool call.
    pub(super) fn codex_activity(&mut self, item: &Value, events: &mut Vec<ProviderEvent>) {
        let id = string(&item["agentThreadId"]);
        if !identifier(id) {
            return;
        }
        let state = match string(&item["kind"]) {
            "completed" => ActivityState::Completed,
            "interrupted" => ActivityState::Failed,
            _ => ActivityState::Started,
        };
        let name = string(&item["agentPath"]).rsplit('/').next();
        self.update(events, id, state, &json!(name))
    }
    pub(super) fn codex_reply(
        &mut self,
        thread: &str,
        item: &Value,
        events: &mut Vec<ProviderEvent>,
    ) {
        if self.states.contains_key(thread) {
            self.message(
                events,
                thread,
                Assistant,
                string(&item["text"]),
                &item["id"],
            )
        }
    }

    pub(super) fn claude(&mut self, frame: &Value, events: &mut Vec<ProviderEvent>) {
        let kind = string(&frame["type"]);
        if kind == "system" {
            let id = string(&frame["tool_use_id"]);
            if !identifier(id) {
                return;
            }
            if frame["subtype"] == "task_started" && frame["task_type"] == "local_agent" {
                self.update(events, id, ActivityState::Started, &frame["subagent_type"])
            }
            if !self.states.contains_key(id) {
                return;
            }
            if frame["is_backgrounded"] == true {
                self.background.insert(id.into());
            }
            if frame["subtype"] == "task_notification" {
                let state = match string(&frame["status"]) {
                    "completed" => ActivityState::Completed,
                    "failed" | "stopped" => ActivityState::Failed,
                    _ => return,
                };
                self.update(events, id, state, &Value::Null)
            }
            return;
        }
        let role = match kind {
            "user" => User,
            "assistant" => Assistant,
            _ => return,
        };
        let content = &frame["message"]["content"];
        let blocks = array(content);
        let parent = string(&frame["parent_tool_use_id"]);
        if identifier(parent) {
            if !self.states.contains_key(parent) {
                self.update(events, parent, ActivityState::Started, &Value::Null)
            }
            let text = content.as_str().map(str::to_owned).unwrap_or_else(|| {
                blocks
                    .iter()
                    .filter(|b| b["type"] == "text")
                    .map(|b| string(&b["text"]))
                    .collect()
            });
            self.message(
                events,
                parent,
                role,
                &text,
                frame.get("uuid").unwrap_or(&frame["message"]["id"]),
            );
        }
        for b in blocks {
            let id = string(&b["id"]);
            if role == Assistant
                && b["type"] == "tool_use"
                && matches!(string(&b["name"]), "Agent" | "Task")
                && identifier(id)
            {
                if b["input"]["run_in_background"] == true {
                    self.background.insert(id.into());
                }
                if !self.states.contains_key(id) {
                    self.update(
                        events,
                        id,
                        ActivityState::Started,
                        &b["input"]["subagent_type"],
                    )
                }
            }
            let id = string(&b["tool_use_id"]);
            if role == User && b["type"] == "tool_result" && self.states.contains_key(id) {
                if b["is_error"] == true {
                    self.update(events, id, ActivityState::Failed, &Value::Null)
                } else if !self.background.contains(id) {
                    self.update(events, id, ActivityState::Completed, &Value::Null)
                }
            }
        }
    }
}
