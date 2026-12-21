use crate::storage::user_home_dir;
use chrono::{DateTime, SecondsFormat, Utc};
use commander_protocol::{
    is_provider_usage, CommanderProviderUsageSource, CommanderProviderUsageWindow, ProviderId,
    ProviderUsage, ProviderUsageWindow,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use tokio::sync::{watch, Mutex as AsyncMutex};

pub const FRESH_MS: i64 = 5 * 60_000;
pub const RETRY_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub provider: ProviderId,
    pub supported: bool,
    pub observed_at: String,
    pub source: CommanderProviderUsageSource,
    pub windows: Vec<ProviderUsageWindow>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQuota {
    pub scope: String,
    pub report: ProviderUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_at: Option<i64>,
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn now_iso8601() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_timestamp_ms(ts: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(ts)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn usage_scope(provider: ProviderId, executable: Option<&str>) -> String {
    let home = user_home_dir();
    let marker: PathBuf = match provider {
        ProviderId::Codex => {
            let base = std::env::var_os("CODEX_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".codex"));
            base.join("auth.json")
        }
        ProviderId::Claude => {
            let base = std::env::var_os("CLAUDE_CONFIG_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".claude"));
            base.join(".credentials.json")
        }
        ProviderId::Antigravity => {
            let base = std::env::var_os("GEMINI_CLI_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or(home);
            base.join(".gemini")
                .join("antigravity-cli")
                .join("antigravity-oauth-token")
        }
    };

    let generation = match std::fs::metadata(&marker) {
        Ok(meta) => {
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            #[cfg(unix)]
            let id_part = {
                use std::os::unix::fs::MetadataExt;
                meta.ino()
            };
            #[cfg(not(unix))]
            let id_part = meta.len();
            format!("{id_part}-{mtime_ms}")
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => "unknown".to_owned(),
    };

    let payload = json!([
        provider.as_str(),
        executable,
        marker.to_string_lossy(),
        generation,
    ]);
    hex::encode(Sha256::digest(payload.to_string().as_bytes()))
}

fn snapshot_view(report: ProviderUsage, source: CommanderProviderUsageSource) -> UsageSnapshot {
    let message = if source == CommanderProviderUsageSource::Stale {
        Some("Refresh failed. Showing the last known quota.".to_owned())
    } else {
        report.message
    };
    UsageSnapshot {
        provider: report.provider,
        supported: report.supported,
        observed_at: report.observed_at,
        source,
        windows: report.windows,
        message,
    }
}

pub fn quota_windows(report: &UsageSnapshot) -> Vec<CommanderProviderUsageWindow> {
    quota_windows_at(report, now_ms())
}

pub fn quota_windows_at(
    report: &UsageSnapshot,
    current_ms: i64,
) -> Vec<CommanderProviderUsageWindow> {
    report
        .windows
        .iter()
        .map(|w| {
            let remaining_percent = w
                .used_percent
                .map(|used| ((100.0 - used) * 1_000_000.0).round() / 1_000_000.0);
            let reset_in_seconds = w.resets_at.as_deref().and_then(|ts| {
                let target_ms = parse_timestamp_ms(ts)?;
                let diff_secs = ((target_ms - current_ms) as f64 / 1000.0).ceil().max(0.0);
                Some(diff_secs)
            });
            CommanderProviderUsageWindow {
                label: w.label.clone(),
                used_percent: w.used_percent,
                remaining: w.remaining,
                limit: w.limit,
                resets_at: w.resets_at.clone(),
                remaining_percent,
                reset_in_seconds,
            }
        })
        .collect()
}

pub fn read_saved_quota(
    conn: &Connection,
    provider: ProviderId,
    scope: &str,
) -> Option<SavedQuota> {
    let id = format!("quota:{}", provider.as_str());
    let evidence_json: String = conn
        .query_row(
            "SELECT evidence_json FROM usage WHERE id = ?1 AND provider = ?2 AND unit = 'snapshot'",
            params![id, provider.as_str()],
            |row| row.get(0),
        )
        .optional()
        .ok()??;
    let raw: Value = serde_json::from_str(&evidence_json).ok()?;
    let obj = raw.as_object()?;
    if obj.get("scope").and_then(Value::as_str) != Some(scope) {
        return None;
    }
    let report_val = obj.get("report")?;
    if !is_provider_usage(report_val) {
        return None;
    }
    let report: ProviderUsage = serde_json::from_value(report_val.clone()).ok()?;
    if report.provider != provider || !report.supported || report.windows.is_empty() {
        return None;
    }
    let failed_at = obj.get("failedAt").and_then(Value::as_i64);
    Some(SavedQuota {
        scope: scope.to_owned(),
        report,
        failed_at,
    })
}

pub fn record_quota_failure(
    conn: &Connection,
    provider: ProviderId,
    observed_at: &str,
    scope: &str,
    failed_at_ms: i64,
) {
    let id = format!("quota:{}", provider.as_str());
    let _ = conn.execute(
        "UPDATE usage
         SET evidence_json = json_set(evidence_json, '$.failedAt', ?1)
         WHERE id = ?2 AND observed_at = ?3 AND json_extract(evidence_json, '$.scope') = ?4",
        params![failed_at_ms, id, observed_at, scope],
    );
}

pub fn save_quota_snapshot(
    conn: &Connection,
    provider: ProviderId,
    started_ms: i64,
    scope: &str,
    report: &ProviderUsage,
) {
    let id = format!("quota:{}", provider.as_str());
    let Ok(evidence) = serde_json::to_string(&json!({
        "scope": scope,
        "report": report,
    })) else {
        return;
    };
    let _ = conn.execute(
        "INSERT INTO usage (id, provider, metric, value, unit, evidence_json, observed_at)
         VALUES (?1, ?2, 'quota', ?3, 'snapshot', ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
           value = excluded.value,
           evidence_json = excluded.evidence_json,
           observed_at = excluded.observed_at
         WHERE usage.value <= excluded.value",
        params![
            id,
            provider.as_str(),
            started_ms as f64,
            evidence,
            report.observed_at
        ],
    );
}

pub type UsageFetchFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ProviderUsage, String>> + Send + 'a>>;

pub trait UsageFetcher: Send + Sync {
    fn fetch<'a>(
        &'a self,
        provider: ProviderId,
        executable: Option<&'a str>,
    ) -> UsageFetchFuture<'a>;
}

pub struct FnUsageFetcher<F>(pub F);

impl<F, Fut> UsageFetcher for FnUsageFetcher<F>
where
    F: Fn(ProviderId, Option<String>) -> Fut + Send + Sync,
    Fut: Future<Output = Result<ProviderUsage, String>> + Send + 'static,
{
    fn fetch<'a>(
        &'a self,
        provider: ProviderId,
        executable: Option<&'a str>,
    ) -> UsageFetchFuture<'a> {
        Box::pin((self.0)(provider, executable.map(str::to_owned)))
    }
}

pub struct UsageCacheReader<F: UsageFetcher> {
    db: Arc<Mutex<Connection>>,
    fetcher: Arc<F>,
    pending: AsyncMutex<HashMap<String, watch::Receiver<Option<UsageSnapshot>>>>,
}

impl<F: UsageFetcher> UsageCacheReader<F> {
    pub fn new(db: Arc<Mutex<Connection>>, fetcher: F) -> Self {
        Self {
            db,
            fetcher: Arc::new(fetcher),
            pending: AsyncMutex::new(HashMap::new()),
        }
    }

    pub async fn read(
        &self,
        provider: ProviderId,
        executable: Option<&str>,
        force: bool,
        cache_only: bool,
    ) -> UsageSnapshot {
        let scope = usage_scope(provider, executable);

        if !cache_only {
            let existing = { self.pending.lock().await.get(&scope).cloned() };
            if let Some(mut rx) = existing {
                if let Some(snap) = rx.borrow().clone() {
                    return snap;
                }
                while rx.changed().await.is_ok() {
                    if let Some(snap) = rx.borrow().clone() {
                        return snap;
                    }
                }
            }
        }

        let saved = {
            let guard = self.db.lock().expect("usage db lock");
            read_saved_quota(&guard, provider, &scope)
        };

        if !force {
            if let Some(ref s) = saved {
                let now = now_ms();
                if let Some(failed_at) = s.failed_at {
                    if now >= failed_at && now - failed_at < RETRY_MS {
                        return snapshot_view(
                            s.report.clone(),
                            CommanderProviderUsageSource::Stale,
                        );
                    }
                } else if let Some(obs_ms) = parse_timestamp_ms(&s.report.observed_at) {
                    let age = now - obs_ms;
                    let all_future = s.report.windows.iter().all(|w| {
                        w.resets_at
                            .as_deref()
                            .is_none_or(|ts| parse_timestamp_ms(ts).is_some_and(|m| m > now))
                    });
                    if (0..FRESH_MS).contains(&age) && all_future {
                        return snapshot_view(
                            s.report.clone(),
                            CommanderProviderUsageSource::Cached,
                        );
                    }
                }
            }
        }

        if cache_only {
            return match saved {
                Some(s) => UsageSnapshot {
                    message: Some("Showing the last known quota.".to_owned()),
                    ..snapshot_view(s.report, CommanderProviderUsageSource::Stale)
                },
                None => UsageSnapshot {
                    provider,
                    supported: false,
                    observed_at: now_iso8601(),
                    source: CommanderProviderUsageSource::Unavailable,
                    windows: Vec::new(),
                    message: None,
                },
            };
        }

        let (tx, rx) = watch::channel(None);
        {
            let mut map = self.pending.lock().await;
            if let Some(mut inflight) = map.get(&scope).cloned() {
                drop(map);
                if let Some(snap) = inflight.borrow().clone() {
                    return snap;
                }
                while inflight.changed().await.is_ok() {
                    if let Some(snap) = inflight.borrow().clone() {
                        return snap;
                    }
                }
            } else {
                map.insert(scope.clone(), rx);
            }
        }

        let snapshot = self.refresh(provider, executable, &scope).await;
        let _ = tx.send(Some(snapshot.clone()));
        self.pending.lock().await.remove(&scope);
        snapshot
    }

    async fn refresh(
        &self,
        provider: ProviderId,
        executable: Option<&str>,
        scope: &str,
    ) -> UsageSnapshot {
        let started = now_ms();
        let report = match self.fetcher.fetch(provider, executable).await {
            Ok(data) => {
                let valid = serde_json::to_value(&data)
                    .ok()
                    .is_some_and(|v| is_provider_usage(&v))
                    && data.provider == provider;
                if valid {
                    Some(data)
                } else {
                    None
                }
            }
            Err(_) => None,
        };

        if usage_scope(provider, executable) != scope {
            return snapshot_view(
                ProviderUsage {
                    provider,
                    supported: false,
                    observed_at: now_iso8601(),
                    windows: Vec::new(),
                    message: Some("Sign-in changed. Refresh usage again.".to_owned()),
                },
                CommanderProviderUsageSource::Unavailable,
            );
        }

        let Some(report) = report.filter(|r| r.supported && !r.windows.is_empty()) else {
            let guard = self.db.lock().expect("usage db lock");
            if let Some(previous) = read_saved_quota(&guard, provider, scope) {
                record_quota_failure(
                    &guard,
                    provider,
                    &previous.report.observed_at,
                    scope,
                    now_ms(),
                );
                return snapshot_view(previous.report, CommanderProviderUsageSource::Stale);
            }
            return snapshot_view(
                ProviderUsage {
                    provider,
                    supported: false,
                    observed_at: now_iso8601(),
                    windows: Vec::new(),
                    message: Some("Could not retrieve quota.".to_owned()),
                },
                CommanderProviderUsageSource::Unavailable,
            );
        };

        let normalized = ProviderUsage {
            provider,
            supported: true,
            observed_at: report.observed_at,
            windows: report
                .windows
                .into_iter()
                .map(|w| ProviderUsageWindow {
                    label: w.label,
                    used_percent: w.used_percent,
                    remaining: w.remaining,
                    limit: w.limit,
                    resets_at: w.resets_at,
                })
                .collect(),
            message: None,
        };
        {
            let guard = self.db.lock().expect("usage db lock");
            save_quota_snapshot(&guard, provider, started, scope, &normalized);
        }
        snapshot_view(normalized, CommanderProviderUsageSource::Live)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::open_store;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn caches_live_quota_serves_cached_and_falls_back_to_stale_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let conn = open_store(Some(&dir.path().to_string_lossy())).unwrap();
        let db = Arc::new(Mutex::new(conn));
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&calls);

        let reader = UsageCacheReader::new(
            db,
            FnUsageFetcher(move |provider, _exec| {
                let n = calls_clone.fetch_add(1, Ordering::SeqCst);
                async move {
                    if n == 0 {
                        Ok(ProviderUsage {
                            provider,
                            supported: true,
                            observed_at: now_iso8601(),
                            windows: vec![ProviderUsageWindow {
                                label: "5h".to_owned(),
                                used_percent: Some(25.5),
                                remaining: None,
                                limit: None,
                                resets_at: Some(
                                    (Utc::now() + chrono::Duration::minutes(30))
                                        .to_rfc3339_opts(SecondsFormat::Millis, true),
                                ),
                            }],
                            message: None,
                        })
                    } else {
                        Err("provider offline".to_owned())
                    }
                }
            }),
        );

        let first = reader.read(ProviderId::Codex, None, false, false).await;
        assert_eq!(first.source, CommanderProviderUsageSource::Live);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let windows = quota_windows(&first);
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].remaining_percent, Some(74.5));
        assert!(windows[0].reset_in_seconds.unwrap() > 1700.0);

        // Second call within 5m hits SQLite cache without calling fetcher
        let second = reader.read(ProviderId::Codex, None, false, false).await;
        assert_eq!(second.source, CommanderProviderUsageSource::Cached);
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Forced refresh fails -> falls back to stale with last known data
        let third = reader.read(ProviderId::Codex, None, true, false).await;
        assert_eq!(third.source, CommanderProviderUsageSource::Stale);
        assert_eq!(third.windows.len(), 1);
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        // Next non-forced read during RETRY_MS returns stale immediately
        let fourth = reader.read(ProviderId::Codex, None, false, false).await;
        assert_eq!(fourth.source, CommanderProviderUsageSource::Stale);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
