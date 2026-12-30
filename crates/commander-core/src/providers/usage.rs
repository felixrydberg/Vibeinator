use super::*;
pub use crate::usage_cache::usage_scope;
use chrono::{DateTime, SecondsFormat, Utc};
use ProviderUsageWindow as Window;

fn label(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    if s.encode_utf16().count() > 100 || redact(s) != s {
        return None;
    }
    let s = s
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || " ._()/-".contains(*c))
        .collect::<String>()
        .trim()
        .to_owned();
    (!s.is_empty()).then_some(s)
}
fn number(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| *n >= 0.)
}
fn percent(v: &Value) -> Option<f64> {
    number(v).filter(|n| *n <= 100.)
}
fn reset(v: &Value) -> Option<String> {
    let ms = if let Some(n) = number(v) {
        if n < 1e12 {
            n * 1000.
        } else {
            n
        }
    } else {
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp_millis() as f64
    };
    if ms <= 0. || ms >= 8.64e15 {
        return None;
    }
    Some(DateTime::from_timestamp_millis(ms as i64)?.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn duration(v: &Value, fallback: &str) -> String {
    match v.as_u64() {
        None | Some(0) => fallback.to_owned(),
        Some(10080) => "Weekly".into(),
        Some(n) if n % 1440 == 0 => format!("{} days", n / 1440),
        Some(n) if n % 60 == 0 => format!("{}h", n / 60),
        Some(n) => format!("{n} min"),
    }
}

fn codex_windows(result: &Value) -> Vec<Window> {
    let mut windows = vec![];
    let buckets = &result["rateLimitsByLimitId"];
    let mut entries: Vec<_> = if let Some(map) = buckets.as_object().filter(|m| !m.is_empty()) {
        map.iter().map(|(k, v)| (k.as_str(), v)).collect()
    } else {
        vec![("codex", &result["rateLimits"])]
    };
    entries.sort_by_key(|(k, _)| *k != "codex");
    for (key, bucket) in entries {
        let prefix = if key == "codex" {
            String::new()
        } else {
            format!(
                "{} · ",
                label(&bucket["limitName"])
                    .or_else(|| label(&json!(key)))
                    .unwrap_or_else(|| "Other".into())
            )
        };
        for (slot, fallback) in [("primary", "Primary"), ("secondary", "Secondary")] {
            let row = &bucket[slot];
            if let Some(used) = percent(&row["usedPercent"]) {
                windows.push(Window {
                    label: prefix.clone() + &duration(&row["windowDurationMins"], fallback),
                    used_percent: Some(used),
                    remaining: None,
                    limit: None,
                    resets_at: reset(&row["resetsAt"]),
                })
            }
        }
    }
    let credits = result["rateLimits"]
        .get("credits")
        .unwrap_or(&buckets["codex"]["credits"]);
    let balance = string(&credits["balance"]);
    if credits["unlimited"] != true && balance.chars().all(|c| c.is_ascii_digit() || c == '.') {
        if let Some(remaining) = balance.parse::<f64>().ok().filter(|n| n.is_finite()) {
            windows.push(Window {
                label: "Credits".into(),
                remaining: Some(remaining),
                used_percent: None,
                limit: None,
                resets_at: None,
            })
        }
    }
    windows
}

async fn codex_usage(cli: &str, cwd: &Path) -> Option<Vec<Window>> {
    let (mut child, _) = spawn_async_command(
        cli,
        &["app-server".into(), "--listen".into(), "stdio://".into()],
        &AsyncSpawnOptions {
            cwd: Some(cwd.into()),
            pipe_stdin: true,
            ..Default::default()
        },
    )
    .ok()?;
    let mut stdin = child.stdin.take()?;
    let stdout = child.stdout.take()?;
    let stderr = child.stderr.take()?;
    let exchange = async move {
        let initialize = json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"commander","title":"Commander","version":"1.0.0"}}});
        stdin
            .write_all((initialize.to_string() + "\n").as_bytes())
            .await
            .ok()?;
        let mut lines = BufReader::new(stdout.take(1048577)).lines();
        let mut expected = 1;
        let mut size = 0;
        while let Some(line) = lines.next_line().await.ok()? {
            size += line.len() + 1;
            if size > 1048576 {
                return None;
            }
            let v: Value = serde_json::from_str(&line).ok()?;
            if !v.is_object() {
                return None;
            }
            if v.get("id").is_none() {
                continue;
            }
            if v["id"] != expected || !v["error"].is_null() || !v["result"].is_object() {
                return None;
            }
            if expected == 2 {
                return Some(codex_windows(&v["result"]));
            }
            expected = 2;
            stdin.write_all(b"{\"method\":\"initialized\"}\n{\"method\":\"account/rateLimits/read\",\"id\":2}\n").await.ok()?;
        }
        None
    };
    let run = async {
        let (windows, err) = tokio::join!(exchange, read_stderr(stderr));
        err.ok()?;
        let windows = windows?;
        child.wait().await.ok()?.success().then_some(windows)
    };
    let windows = timeout(Duration::from_secs(8), run).await.ok().flatten();
    if windows.is_none() {
        terminate_owned_process_tree(&mut child, Default::default()).await;
    }
    windows
}

fn claude_windows(stdout: &str) -> Option<Vec<Window>> {
    let mut windows = vec![];
    for line in stdout.lines().filter(|s| !s.trim().is_empty()) {
        let frame: Value = serde_json::from_str(line).ok()?;
        if frame["type"] == "result" && (frame["is_error"] == true || frame["subtype"] != "success")
        {
            return None;
        }
        if frame["type"] != "assistant" {
            continue;
        }
        for row in array(&frame["usage_report"]["rate_limits"]["limits"]) {
            let Some(used) = percent(&row["percent"]) else {
                continue;
            };
            let scope = &row["scope"];
            let detail = label(&scope["model"]["display_name"])
                .or_else(|| label(&scope["surface"]["display_name"]));
            let group = match string(&row["kind"]) {
                "session" => "Session".to_owned(),
                "weekly_all" | "weekly_scoped" => "Weekly".to_owned(),
                _ if row["group"] == "weekly" => "Weekly".to_owned(),
                _ => label(&row["group"])
                    .or_else(|| label(&row["kind"]))
                    .unwrap_or_else(|| "Plan limit".into()),
            };
            windows.push(Window {
                label: detail.map(|d| format!("{group} · {d}")).unwrap_or(group),
                used_percent: Some(used),
                resets_at: reset(&row["resets_at"]),
                remaining: None,
                limit: None,
            });
        }
    }
    Some(windows)
}

fn agy_windows(row: &Value, group: Option<&str>, depth: u8, windows: &mut Vec<Window>) {
    if depth > 5 || windows.len() > 100 {
        return;
    }
    if row.is_array() {
        for child in array(row) {
            agy_windows(child, group, depth + 1, windows)
        }
        return;
    }
    if !row.is_object() || row["disabled"] == true || row["status"] == "ERROR" {
        return;
    }
    if let Some(command) = row.get("command") {
        if matches!(string(&command["name"]), "usage" | "quota") {
            agy_windows(&command["data"], group, depth + 1, windows)
        }
        return;
    }
    let pick = |keys: &[&str]| {
        keys.iter()
            .find_map(|&key| row.get(key).filter(|v| !v.is_null()))
            .unwrap_or(&Value::Null)
    };
    let name = label(pick(&[
        "displayName",
        "display_name",
        "label",
        "name",
        "modelGroup",
        "model_group",
        "model",
        "group",
        "bucketId",
        "bucket_id",
    ]));
    let children = pick(&[
        "groups", "quotas", "limits", "buckets", "data", "result", "usage",
    ]);
    if children.is_object() || children.is_array() {
        agy_windows(children, name.as_deref().or(group), depth + 1, windows);
        return;
    }
    let used = number(pick(&["used", "usedCount"]));
    let limit = number(pick(&["limit", "total", "maxCount"])).filter(|n| *n > 0.);
    let remaining = number(pick(&[
        "remaining",
        "remainingCount",
        "remaining_count",
        "remaining_amount",
        "remainingAmount",
    ]))
    .or_else(|| Some(limit? - used?))
    .filter(|n| *n >= 0.);
    let left = percent(pick(&[
        "remainingPercent",
        "remaining_percent",
        "percent_remaining",
    ]));
    let fraction = number(pick(&["remainingFraction", "remaining_fraction"])).filter(|n| *n <= 1.);
    let used_percent = percent(pick(&["usedPercent", "used_percent", "percent_used"]))
        .or_else(|| left.map(|l| 100. - l))
        .or_else(|| fraction.map(|f| (1. - f) * 100.))
        .or_else(|| Some(100. * (1. - remaining? / limit?)))
        .filter(|n| *n >= 0.);
    if remaining.is_none() && used_percent.is_none() {
        return;
    }
    let window = label(if row["limit"].is_string() {
        &row["limit"]
    } else {
        &row["window"]
    });
    let title = [group, name.as_deref(), window.as_deref()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
    windows.push(Window {
        label: if title.is_empty() {
            "Model quota".into()
        } else {
            title.chars().take(120).collect()
        },
        used_percent,
        remaining,
        limit,
        resets_at: reset(pick(&[
            "resetsAt",
            "resets_at",
            "resetAt",
            "reset_at",
            "resetTime",
            "reset_time",
        ])),
    })
}

async fn windows(provider: ProviderId, cli: &str, cwd: &Path) -> Result<Vec<Window>, &'static str> {
    const UNAVAILABLE: &str = "Quota unavailable. Check the CLI version, sign-in and plan support.";
    if provider == Codex {
        return codex_usage(cli, cwd).await.ok_or(UNAVAILABLE);
    }
    let out = command(None, cli, &["--version"], cwd, 65536).await;
    if out.error.is_some() || out.status != Some(0) {
        return Err("Could not verify the provider CLI version.");
    }
    if !supports_usage(provider, version(&out).as_deref()) {
        return Err("This CLI version does not support structured quota reports.");
    }
    let args: &[&str] = if provider == Claude {
        &[
            "--safe-mode",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--tools",
            "",
            "--output-format",
            "stream-json",
            "--verbose",
            "--print",
            "/usage",
        ]
    } else {
        &["usage", "--json"]
    };
    let out = command(None, cli, args, cwd, 1048576).await;
    if out.error.is_some() || out.status != Some(0) {
        return Err(UNAVAILABLE);
    }
    if provider == Claude {
        return claude_windows(&out.stdout).ok_or(UNAVAILABLE);
    }
    let mut windows = vec![];
    agy_windows(
        &serde_json::from_str(&out.stdout).map_err(|_| UNAVAILABLE)?,
        None,
        0,
        &mut windows,
    );
    Ok(windows)
}

pub fn get_provider_usage(provider: ProviderId, executable: Option<&str>) -> ProviderUsage {
    let (_, cli) = executable_for(
        provider,
        executable,
        &std::env::current_dir().unwrap_or_default(),
    );
    let outcome = match (
        cli,
        tempfile::Builder::new()
            .prefix("commander-usage-")
            .tempdir(),
    ) {
        (Some(cli), Ok(cwd)) => block_on(windows(provider, &cli, cwd.path())),
        _ => Err("Provider CLI unavailable. Check its executable path."),
    };
    let (windows, message) = match outcome {
        Ok(w) if (1..=100).contains(&w.len()) => (w, None),
        other => (
            vec![],
            Some(
                other
                    .err()
                    .unwrap_or(
                        "Quota unavailable. Check the CLI version, sign-in and plan support.",
                    )
                    .into(),
            ),
        ),
    };
    ProviderUsage {
        provider,
        supported: message.is_none(),
        observed_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        windows,
        message,
    }
}
