//! Translates each provider's permission request to Commander's one request format, and
//! Commander's allow or decline back to the provider's reply. No policy lives here.
use super::*;
use crate::credentials::sanitize_json_value;
use commander_protocol::CommanderApprovalKind as Kind;

#[derive(Debug, Clone, PartialEq)]
pub struct ApprovalRequest {
    pub kind: Kind,
    /// The exact command or path, before credentials are removed.
    pub target: String,
    pub reason: Option<String>,
    pub outside_sandbox: bool,
}

/// The turn owner's side of a provider's permission requests.
pub trait Approvals {
    /// Saves a request. Returns its ID and the decision, or `None` while the user decides.
    fn request(&mut self, ask: ApprovalRequest) -> Result<(String, Option<bool>), String>;
    fn answer(&mut self, id: &str) -> Result<Option<bool>, String>;
    /// The provider no longer needs an answer.
    fn withdraw(&mut self, id: &str) -> Result<(), String>;
}

pub(super) enum Incoming {
    Ask(ApprovalRequest),
    /// The user cannot usefully answer this, so it is declined without a request.
    Refuse,
}

fn text<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| v[*k].as_str())
        .filter(|s| !s.trim().is_empty())
}

fn ask(kind: Kind, target: impl Into<String>, reason: Option<&str>) -> ApprovalRequest {
    ApprovalRequest {
        kind,
        target: target.into(),
        reason: reason
            .map(|r| subagents::safe_text(r, 1000))
            .filter(|r| !r.is_empty()),
        outside_sandbox: false,
    }
}

/// Shows a tool's arguments without credentials. Arguments that cannot be cleaned are refused.
fn tool(name: &str, args: &Value, reason: Option<&str>) -> Option<ApprovalRequest> {
    let (args, _) = sanitize_json_value(args).ok()?;
    Some(ask(Kind::Other, format!("{name} {args}"), reason))
}

/// A command means something else in another folder, so the folder is part of what is approved.
fn command_in(command: &str, cwd: Option<&str>, root: &str) -> String {
    match cwd {
        Some(cwd) if Path::new(cwd) != Path::new(root) => format!("{command}\n(in {cwd})"),
        _ => command.into(),
    }
}

/// The key a provider uses for one request.
pub(super) fn key(provider: ProviderId, frame: &Value) -> String {
    frame[if provider == Claude {
        "request_id"
    } else {
        "id"
    }]
    .to_string()
}

pub(super) fn is_request(provider: ProviderId, frame: &Value) -> bool {
    match provider {
        Claude => frame["type"] == "control_request",
        _ => frame["method"].is_string() && !frame["id"].is_null(),
    }
}

pub(super) fn parse(
    input: &RunProviderInput,
    frame: &Value,
    files: &HashMap<String, Vec<String>>,
) -> Option<Incoming> {
    let params = &frame["params"];
    Some(match input.provider {
        Claude => {
            let r = &frame["request"];
            if r["subtype"] != "can_use_tool" {
                return None;
            }
            let (name, args) = (string(&r["tool_name"]), &r["input"]);
            // Allowing these cannot answer them, and leaving plan mode would end read-only.
            if r["requires_user_interaction"] == true
                || matches!(name, "ExitPlanMode" | "EnterPlanMode" | "AskUserQuestion")
            {
                return Some(Incoming::Refuse);
            }
            let (kind, target) = match name {
                "Bash" | "PowerShell" => (Kind::Command, text(args, &["command"])),
                "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => (
                    Kind::FileChange,
                    text(args, &["file_path", "notebook_path"]),
                ),
                "Read" | "Grep" => (Kind::FileRead, text(args, &["file_path", "path"])),
                _ => (Kind::Other, None),
            };
            let reason = text(r, &["decision_reason", "description"]);
            let request = match target {
                Some(target) => Some(ask(kind, target, reason)),
                None => tool(name, args, reason),
            };
            let Some(mut request) = request else {
                return Some(Incoming::Refuse);
            };
            request.outside_sandbox = args["dangerouslyDisableSandbox"] == true;
            Incoming::Ask(request)
        }
        Codex => {
            let reason = text(params, &["reason"]);
            let mut request = match string(&frame["method"]) {
                "item/commandExecution/requestApproval" => {
                    if params["availableDecisions"]
                        .as_array()
                        .is_some_and(|d| !d.iter().any(|d| d == "accept"))
                    {
                        return Some(Incoming::Refuse);
                    }
                    let command = text(params, &["command"]);
                    let network = &params["networkApprovalContext"];
                    if !network.is_null() {
                        let (host, protocol) = (string(&network["host"]), &network["protocol"]);
                        let during = command.map_or(String::new(), |c| format!("\n(during {c})"));
                        ask(
                            Kind::Other,
                            format!("Network access to {host} ({}){during}", string(protocol)),
                            reason,
                        )
                    } else if params["kind"] == "writeStdin" {
                        let command = command.unwrap_or("a running command");
                        ask(Kind::Other, format!("Send input to {command}"), reason)
                    } else if let Some(command) = command {
                        ask(
                            Kind::Command,
                            command_in(command, params["cwd"].as_str(), &input.cwd),
                            reason,
                        )
                    } else {
                        return Some(Incoming::Refuse);
                    }
                }
                "item/fileChange/requestApproval" => {
                    let paths = files.get(string(&params["itemId"]));
                    match (params["grantRoot"].as_str(), paths) {
                        // Codex keeps this grant for later changes, so it is not one file change.
                        (Some(root), _) => ask(
                            Kind::Other,
                            format!("Change any file in {root} until this turn's session ends"),
                            reason,
                        ),
                        (None, Some(paths)) if !paths.is_empty() => {
                            ask(Kind::FileChange, paths.join("\n"), reason)
                        }
                        _ => return Some(Incoming::Refuse),
                    }
                }
                "item/permissions/requestApproval" => ask(
                    Kind::Other,
                    format!("Extra permissions {}", params["permissions"]),
                    reason,
                ),
                _ => return None,
            };
            // Codex asks when its sandbox would block the action, so an approval can run past it.
            request.outside_sandbox = true;
            Incoming::Ask(request)
        }
        Antigravity => {
            if frame["method"] != "session/request_permission" {
                return None;
            }
            if option(frame, "allow_once").is_none() {
                return Some(Incoming::Refuse);
            }
            let call = &params["toolCall"];
            let args = if call["rawInput"].is_object() {
                &call["rawInput"]
            } else {
                &call["args"]
            };
            let command = text(args, &["CommandLine", "command"]);
            let path = text(args, &["Path", "AbsolutePath", "TargetFile", "path"]);
            Incoming::Ask(match (string(&call["kind"]), command, path) {
                ("execute", Some(command), _) => ask(
                    Kind::Command,
                    command_in(command, text(args, &["Cwd", "cwd"]), &input.cwd),
                    None,
                ),
                ("edit" | "delete", _, Some(path)) => ask(Kind::FileChange, path, None),
                ("read", _, Some(path)) => ask(Kind::FileRead, path, None),
                _ => {
                    let name = text(call, &["name", "title"]).unwrap_or("Tool");
                    return Some(tool(name, args, None).map_or(Incoming::Refuse, Incoming::Ask));
                }
            })
        }
    })
}

fn option<'a>(frame: &'a Value, kind: &str) -> Option<&'a Value> {
    array(&frame["params"]["options"])
        .iter()
        .find(|o| o["kind"] == kind)
        .map(|o| &o["optionId"])
}

/// Answers one request. Only single-use approvals are ever sent: the thread rule is Commander's.
pub(super) fn reply(provider: ProviderId, frame: &Value, allow: bool) -> Value {
    let id = &frame["id"];
    match provider {
        Claude => {
            let response = if allow {
                json!({"behavior":"allow","updatedInput":frame["request"]["input"]})
            } else {
                json!({"behavior":"deny","message":"Commander declined this action. Continue without it and say what was not done."})
            };
            json!({"type":"control_response","response":{"subtype":"success","request_id":frame["request_id"],"response":response}})
        }
        Codex if frame["method"] == "item/permissions/requestApproval" => {
            let granted = if allow {
                frame["params"]["permissions"].clone()
            } else {
                json!({})
            };
            json!({"id":id,"result":{"permissions":granted,"scope":"turn"}})
        }
        Codex => json!({"id":id,"result":{"decision":if allow {"accept"} else {"decline"}}}),
        Antigravity => {
            let outcome = match option(frame, if allow { "allow_once" } else { "reject_once" }) {
                Some(id) => json!({"outcome":"selected","optionId":id}),
                None => json!({"outcome":"cancelled"}),
            };
            json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}})
        }
    }
}

/// Tells the provider that Commander does not implement a request, so it never waits for one.
pub(super) fn unsupported(provider: ProviderId, frame: &Value) -> Value {
    if provider == Claude {
        json!({"type":"control_response","response":{"subtype":"error","request_id":frame["request_id"],"error":"Unsupported request."}})
    } else {
        json!({"jsonrpc":"2.0","id":frame["id"],"error":{"code":-32601,"message":"Unsupported request."}})
    }
}
