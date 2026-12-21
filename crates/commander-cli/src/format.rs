use commander_protocol::*;
use serde_json::json;
use std::io::{self, Write};

fn safe(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}

pub fn event(event: CommanderEvent, json: bool) {
    if json {
        println!("{}", json!({"event":event}));
        return;
    }
    match event {
        CommanderEvent::TurnPrepared { turn_id, .. } => {
            eprintln!("Turn {} prepared.", safe(&turn_id))
        }
        CommanderEvent::TurnTextDelta { text, .. } => {
            print!("{}", safe(&text));
            let _ = io::stdout().flush();
        }
        CommanderEvent::TurnStatus { status, .. } => {
            eprintln!("Provider status: {}.", json!(status).as_str().unwrap())
        }
        CommanderEvent::TurnRecovered { turn_id, .. } => eprintln!(
            "Recovered turn {}. Delivery requires review.",
            safe(&turn_id)
        ),
        _ => {}
    }
}

fn duration(reset: &str) -> String {
    let Ok(at) = chrono::DateTime::parse_from_rfc3339(reset) else {
        return String::new();
    };
    let s = at.timestamp() - chrono::Utc::now().timestamp();
    let time = match s {
        ..=0 => return "Reset time passed · refresh for current quota".into(),
        1..60 => format!("{s}s"),
        60..3600 => format!("{}m {}s", s / 60, s % 60),
        3600..86400 => format!("{}h {}m", s / 3600, s / 60 % 60),
        _ => format!("{}d {}h", s / 86400, s / 3600 % 24),
    };
    format!("Resets in {time}")
}

fn quota(usage: &CommanderProviderUsage) -> String {
    let mut lines = vec![format!(
        "{} quota · {} · {}",
        usage.provider,
        json!(usage.source).as_str().unwrap(),
        usage.observed_at
    )];
    lines.extend(usage.message.clone());
    for window in &usage.windows {
        let mut values = Vec::new();
        if let Some(percent) = window.remaining_percent {
            values.push(format!("{}%", (percent * 100.).round() / 100.))
        }
        if let Some(n) = window.remaining {
            values.push(
                window
                    .limit
                    .map_or_else(|| n.to_string(), |l| format!("{n} of {l}")),
            )
        }
        let reset = window
            .resets_at
            .as_ref()
            .map(|at| format!(" · {} ({at})", duration(at)))
            .unwrap_or_default();
        lines.push(format!(
            "{}  {} left{reset}",
            window.label,
            values.join(" · ")
        ));
    }
    let t = &usage.recorded_totals;
    let counts = [
        (t.input_tokens, "input"),
        (t.output_tokens, "output"),
        (t.cached_input_tokens, "cached input"),
        (t.thinking_tokens, "thinking"),
        (t.total_tokens, "total"),
    ]
    .into_iter()
    .filter_map(|(n, label)| n.map(|n| format!("{n} {label}")))
    .collect::<Vec<_>>();
    if !counts.is_empty() {
        lines.push(format!("Recorded tokens · {}", counts.join(" · ")))
    }
    lines.join("\n")
}

fn tokens(usage: &CommanderTaskUsage) -> String {
    let Some(total) = usage.total_tokens else {
        return "Token count unavailable".into();
    };
    let mut metrics = vec![format!(
        "{total} token{}",
        if total == 1 { "" } else { "s" }
    )];
    if let Some(n) = usage.input.tokens {
        metrics.push(format!("{n} input"))
    }
    if let Some(n) = usage.output.tokens {
        metrics.push(format!("{n} output"))
    }
    if let Some(n) = usage.cached_input.tokens {
        let turns = usage.cached_input.reported_turns;
        metrics.push(match usage.input.tokens {
            Some(input) if turns == usage.input.reported_turns && n <= input => {
                format!("{n} cached · {} uncached input", input - n)
            }
            _ => format!("{n} cached input ({turns}/{} turns)", usage.turn_count),
        });
    }
    if let Some(rate) = &usage.output_rate {
        let n = rate.measured_turns;
        metrics.push(format!(
            "{} output tok/s turn avg ({n} turn{})",
            (rate.tokens_per_second * 100.).round() / 100.,
            if n == 1 { "" } else { "s" }
        ))
    }
    if usage.reported_turns != usage.turn_count {
        metrics.push(format!(
            "{}/{} turns",
            usage.reported_turns, usage.turn_count
        ))
    }
    metrics.join(" · ")
}

fn overview_text(overview: &CommanderTaskOverview) -> String {
    let mut lines = Vec::new();
    if let CommanderGitSummary::Available {
        branch,
        files,
        truncated,
    } = &overview.git
    {
        lines.push(format!(
            "Git · {} · Changed files · {}{}",
            branch.as_deref().unwrap_or("Detached HEAD"),
            files.len(),
            if *truncated { "+" } else { "" }
        ));
        for file in files {
            let stats = match (file.untracked, file.added, file.removed) {
                (true, _, _) => "untracked".into(),
                (_, Some(a), Some(r)) => format!("+{a} -{r}"),
                _ => "binary".into(),
            };
            lines.push(format!("  {stats}  {}", file.path));
        }
    } else {
        lines.push("Git unavailable".into())
    }
    lines.push(format!(
        "Recorded subagents · {}{}",
        overview.subagents.len(),
        if overview.truncated {
            " (recent events only)"
        } else {
            ""
        }
    ));
    for a in &overview.subagents {
        lines.push(format!(
            "  {} · {} · {}",
            json!(a.provider).as_str().unwrap(),
            a.name.as_ref().unwrap_or(&a.id),
            json!(a.state).as_str().unwrap()
        ));
    }
    lines.join("\n")
}

pub fn result(result: &CommanderResult, json: bool) -> u8 {
    if json {
        println!("{}", json!(result))
    }
    let (command, value) = match result {
        CommanderResult::Err { error, .. } => {
            eprintln!("{}: {}", safe(&error.code), safe(&error.message));
            return 1;
        }
        CommanderResult::Ok { command, value, .. } => (command, value),
    };
    let mut code = 0;
    if let CommanderValue::Turn { turn, .. } = value {
        let state = json!(turn.delivery_state);
        let outcome = turn
            .outcome
            .map(|v| v.as_str())
            .unwrap_or_else(|| state.as_str().unwrap());
        eprintln!("Turn {} ended with {outcome}.", safe(&turn.id));
        if matches!(outcome, "failed" | "uncertain") {
            code = 1
        }
    }
    if !json {
        match value {
            CommanderValue::Usage { usage } => println!("{}", safe(&quota(usage))),
            CommanderValue::TokenUsage { token_usage } => {
                println!("Chat usage · {}", tokens(token_usage))
            }
            CommanderValue::Overview { overview } => println!("{}", safe(&overview_text(overview))),
            CommanderValue::Diff { diff } => {
                print!("{}", safe(&diff.patch));
                if diff.truncated {
                    println!("\n[Diff truncated]")
                }
            }
            CommanderValue::Task {
                task,
                workflow: Some(workflow),
                ..
            } if command.starts_with("workflows.") => {
                println!(
                    "Workflow {command} · task {} · phase {}",
                    safe(&task.id),
                    json!(workflow.phase).as_str().unwrap()
                );
                let plans = workflow
                    .plans
                    .iter()
                    .map(|p| {
                        format!(
                            "{}={}",
                            p.provider,
                            p.turn_id.as_deref().unwrap_or("pending")
                        )
                    })
                    .collect::<Vec<_>>();
                if !plans.is_empty() {
                    println!("Plan turns: {}", safe(&plans.join(", ")))
                }
                println!(
                    "Workspace writes: {} for this command.",
                    if command == "workflows.implement" {
                        "explicitly authorized"
                    } else {
                        "not requested"
                    }
                );
            }
            _ => println!("{:#}", json!(result)),
        }
    }
    code
}
