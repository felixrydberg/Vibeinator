use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

const REDACTED: &str = "[redacted]";
const MAX_JWT_CANDIDATE: usize = 512;
const MAX_PENDING_CANDIDATE: usize = 48;
const MAX_SANITIZE_DEPTH: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CredentialError {
    #[error("Legacy JSON exceeds the supported nesting depth.")]
    MaxDepthExceeded,
    #[error("Invalid JSON: {0}")]
    InvalidJson(String),
}

struct CredentialRule {
    pattern: Regex,
    replacement: &'static str,
}

fn credential_rules() -> &'static [CredentialRule] {
    static RULES: OnceLock<Vec<CredentialRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        vec![
            CredentialRule {
                pattern: Regex::new(r"(?i)\bBearer\s+\S+").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\bsk-ant-[A-Za-z0-9_-]+").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\bsk-[A-Za-z0-9_-]{16,}").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}")
                    .expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\bgithub_pat_[A-Za-z0-9_]{20,}").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\bxox[abprs]-[A-Za-z0-9-]+").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\bAKIA[0-9A-Z]{16}\b").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\bAIza[A-Za-z0-9_-]{35}\b").expect("valid regex"),
                replacement: REDACTED,
            },
            CredentialRule {
                pattern: Regex::new(r"\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
                    .expect("valid regex"),
                replacement: REDACTED,
            },
        ]
    })
}

fn sensitive_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(token|secret|password|credential|authorization|cookie|private.?key|api.?key)",
        )
        .expect("valid regex")
    })
}

fn token_count_keys() -> &'static HashSet<&'static str> {
    static KEYS: OnceLock<HashSet<&'static str>> = OnceLock::new();
    KEYS.get_or_init(|| {
        [
            "tokens",
            "tokencount",
            "tokencounts",
            "inputtokens",
            "outputtokens",
            "cachedinputtokens",
            "thinkingtokens",
            "totaltokens",
            "prompttokens",
            "completiontokens",
            "reasoningtokens",
            "cachereadinputtokens",
            "cachecreationinputtokens",
            "inputtokencount",
            "outputtokencount",
            "totaltokencount",
        ]
        .into_iter()
        .collect()
    })
}

fn jwt_partial_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bey?$").expect("valid regex"))
}

struct TokenStart {
    prefix: &'static str,
    minimum: usize,
}

const TOKEN_STARTS: &[TokenStart] = &[
    TokenStart {
        prefix: "sk-ant-",
        minimum: 1,
    },
    TokenStart {
        prefix: "sk-",
        minimum: 16,
    },
    TokenStart {
        prefix: "ghp_",
        minimum: 20,
    },
    TokenStart {
        prefix: "gho_",
        minimum: 20,
    },
    TokenStart {
        prefix: "ghs_",
        minimum: 20,
    },
    TokenStart {
        prefix: "ghu_",
        minimum: 20,
    },
    TokenStart {
        prefix: "ghr_",
        minimum: 20,
    },
    TokenStart {
        prefix: "github_pat_",
        minimum: 20,
    },
    TokenStart {
        prefix: "xox",
        minimum: 3,
    },
    TokenStart {
        prefix: "AKIA",
        minimum: 16,
    },
    TokenStart {
        prefix: "AIza",
        minimum: 35,
    },
];

pub fn redact_provider_credentials(text: &str) -> String {
    let mut redacted = text.to_owned();
    for rule in credential_rules() {
        redacted = rule
            .pattern
            .replace_all(&redacted, rule.replacement)
            .into_owned();
    }
    redacted
}

fn is_ascii_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn is_token_continuation(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

fn is_sensitive_object_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    !token_count_keys().contains(normalized.as_str()) && sensitive_key_regex().is_match(key)
}

fn sanitize_value_inner(value: &Value, depth: usize) -> Result<(Value, bool), CredentialError> {
    if depth > MAX_SANITIZE_DEPTH {
        return Err(CredentialError::MaxDepthExceeded);
    }
    match value {
        Value::String(s) => {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                let (nested_val, nested_changed) = sanitize_value_inner(&parsed, depth + 1)?;
                if nested_changed {
                    let serialized = serde_json::to_string(&nested_val)
                        .map_err(|err| CredentialError::InvalidJson(err.to_string()))?;
                    return Ok((Value::String(serialized), true));
                }
            }
            let redacted = redact_provider_credentials(s);
            let changed = redacted != *s;
            Ok((Value::String(redacted), changed))
        }
        Value::Array(items) => {
            let mut changed = false;
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let (sanitized, item_changed) = sanitize_value_inner(item, depth + 1)?;
                changed |= item_changed;
                out.push(sanitized);
            }
            Ok((Value::Array(out), changed))
        }
        Value::Object(map) => {
            let mut changed = false;
            let mut out = Map::with_capacity(map.len());
            for (key, child) in map {
                if is_sensitive_object_key(key) {
                    changed = true;
                    continue;
                }
                let (sanitized, child_changed) = sanitize_value_inner(child, depth + 1)?;
                changed |= child_changed;
                out.insert(key.clone(), sanitized);
            }
            Ok((Value::Object(out), changed))
        }
        _ => Ok((value.clone(), false)),
    }
}

pub fn sanitize_json_value(value: &Value) -> Result<(Value, bool), CredentialError> {
    sanitize_value_inner(value, 0)
}

pub fn sanitize_json_object(value: &Value) -> Result<Map<String, Value>, CredentialError> {
    let (sanitized, _) = sanitize_json_value(value)?;
    match sanitized {
        Value::Object(map) => Ok(map),
        _ => Ok(Map::new()),
    }
}

pub fn sanitize_json_text(text: Option<&str>) -> Result<String, CredentialError> {
    let Some(raw) = text else {
        return Ok("{}".to_owned());
    };
    let parsed: Value =
        serde_json::from_str(raw).map_err(|err| CredentialError::InvalidJson(err.to_string()))?;
    let (sanitized, changed) = sanitize_json_value(&parsed)?;
    if changed {
        serde_json::to_string(&sanitized)
            .map_err(|err| CredentialError::InvalidJson(err.to_string()))
    } else {
        Ok(raw.to_owned())
    }
}

pub fn sanitize_historical_text(text: &str) -> Result<String, CredentialError> {
    let (sanitized, _) = sanitize_json_value(&Value::String(text.to_owned()))?;
    match sanitized {
        Value::String(s) => Ok(s),
        _ => Ok(text.to_owned()),
    }
}

#[derive(Clone, Copy)]
struct MatchSpan {
    start: usize,
    end: usize,
}

fn unfinished_credential_start(text: &str, complete_matches: &[MatchSpan]) -> Option<usize> {
    let mut word_start = text.len();
    for (idx, ch) in text.char_indices().rev() {
        if ch.is_whitespace() {
            break;
        }
        word_start = idx;
    }

    if let Some(rel_jwt) = text[word_start..].find("eyJ") {
        let jwt_start = word_start + rel_jwt;
        let prev_is_word = text[..jwt_start]
            .chars()
            .next_back()
            .is_some_and(is_ascii_word_char);
        let covered = complete_matches
            .iter()
            .any(|m| jwt_start >= m.start && jwt_start < m.end);
        if !prev_is_word && !covered {
            return Some(jwt_start);
        }
    }

    if let Some(m) = jwt_partial_regex().find(text) {
        let covered = complete_matches
            .iter()
            .any(|cm| m.start() >= cm.start && text.len() <= cm.end);
        if !covered {
            return Some(m.start());
        }
    }

    let char_starts: Vec<usize> = text.char_indices().map(|(i, _)| i).collect();
    let first_idx = char_starts.len().saturating_sub(MAX_PENDING_CANDIDATE);

    for &start in &char_starts[first_idx..] {
        if complete_matches
            .iter()
            .any(|m| start >= m.start && start < m.end)
        {
            continue;
        }
        if start > 0
            && text[..start]
                .chars()
                .next_back()
                .is_some_and(is_ascii_word_char)
        {
            continue;
        }
        let tail = &text[start..];
        let lower_tail = tail.to_lowercase();
        let bearer = "bearer";
        if lower_tail.len() < bearer.len() && bearer.starts_with(&lower_tail) {
            return Some(start);
        }
        if lower_tail.starts_with(bearer) {
            let after_prefix = &tail[bearer.len()..];
            if after_prefix.is_empty()
                || (after_prefix.chars().all(char::is_whitespace)
                    && after_prefix.chars().count() < MAX_PENDING_CANDIDATE)
            {
                return Some(start);
            }
        }
        for token in TOKEN_STARTS {
            let tail_chars = tail.chars().count();
            let prefix_chars = token.prefix.len();
            let compare_len = tail_chars.min(prefix_chars);
            let tail_prefix: String = tail.chars().take(compare_len).collect();
            if !tail_prefix.eq_ignore_ascii_case(&token.prefix[..compare_len]) {
                continue;
            }
            if tail_chars < prefix_chars {
                return Some(start);
            }
            let after = &tail[token.prefix.len()..];
            let body_len = after
                .chars()
                .take_while(|&c| is_token_continuation(c))
                .count();
            let minimum = if token.prefix == "xox" {
                5
            } else {
                token.minimum
            };
            if body_len < minimum && body_len == after.chars().count() {
                return Some(start);
            }
        }
    }

    None
}

#[derive(Clone, Copy)]
enum ContinuationMode {
    TokenChar,
    NonWhitespace,
}

impl ContinuationMode {
    fn matches(self, c: char) -> bool {
        match self {
            Self::TokenChar => is_token_continuation(c),
            Self::NonWhitespace => !c.is_whitespace(),
        }
    }
}

pub struct StreamingCredentialRedactor {
    pending: String,
    continuing_token: bool,
    continuation_mode: ContinuationMode,
}

impl Default for StreamingCredentialRedactor {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingCredentialRedactor {
    pub fn new() -> Self {
        Self {
            pending: String::new(),
            continuing_token: false,
            continuation_mode: ContinuationMode::TokenChar,
        }
    }

    pub fn write(&mut self, text: &str) -> String {
        let mut combined = String::with_capacity(self.pending.len() + text.len());
        combined.push_str(&self.pending);
        combined.push_str(text);
        self.pending.clear();

        if self.continuing_token {
            let skip = combined
                .char_indices()
                .find(|&(_, c)| !self.continuation_mode.matches(c))
                .map(|(idx, _)| idx);
            match skip {
                None => return String::new(),
                Some(idx) => {
                    combined = combined[idx..].to_owned();
                    self.continuing_token = false;
                    self.continuation_mode = ContinuationMode::TokenChar;
                }
            }
        }

        let rules = credential_rules();
        let mut complete_matches = Vec::new();
        for rule in rules {
            for m in rule.pattern.find_iter(&combined) {
                complete_matches.push(MatchSpan {
                    start: m.start(),
                    end: m.end(),
                });
            }
        }

        let unfinished = unfinished_credential_start(&combined, &complete_matches);
        if let Some(start) = unfinished {
            let candidate = &combined[start..];
            if candidate.chars().count() >= MAX_JWT_CANDIDATE
                && candidate.len() >= 3
                && candidate[..3].eq_ignore_ascii_case("eyj")
            {
                let delimiter = candidate
                    .char_indices()
                    .find(|&(_, c)| c.is_whitespace())
                    .map(|(idx, _)| idx);
                let rest = match delimiter {
                    Some(idx) => &candidate[idx..],
                    None => "",
                };
                self.continuing_token = delimiter.is_none();
                self.continuation_mode = ContinuationMode::NonWhitespace;
                return format!(
                    "{}{REDACTED}{rest}",
                    redact_provider_credentials(&combined[..start])
                );
            }
        }

        let safe = match unfinished {
            Some(start) => {
                self.pending = combined[start..].to_owned();
                &combined[..start]
            }
            None => combined.as_str(),
        };

        let mut redacted = safe.to_owned();
        for (index, rule) in rules.iter().enumerate() {
            for m in rule.pattern.find_iter(safe) {
                if m.end() == safe.len() {
                    self.continuing_token = true;
                    self.continuation_mode = if index == 0 {
                        ContinuationMode::NonWhitespace
                    } else {
                        ContinuationMode::TokenChar
                    };
                }
            }
            redacted = rule
                .pattern
                .replace_all(&redacted, rule.replacement)
                .into_owned();
        }
        redacted
    }

    pub fn flush(&mut self) -> String {
        let text = std::mem::take(&mut self.pending);
        self.continuing_token = false;
        self.continuation_mode = ContinuationMode::TokenChar;
        redact_provider_credentials(&text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_all_static_credential_formats() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-";
        let samples = [
            "Authorization: Bearer super_secret_value_123",
            "key=sk-ant-api03-1234567890abcdef",
            "openai=sk-1234567890abcdef1234",
            "gh=ghp_1234567890abcdefghij1234",
            "pat=github_pat_1234567890abcdefghij_1234",
            "slack=xoxb-123456-789012-abcdef",
            "aws=AKIAIOSFODNN7EXAMPLE",
            "google=AIzaSyA12345678901234567890123456789012",
            jwt,
        ];
        for sample in samples {
            let out = redact_provider_credentials(sample);
            assert!(
                out.contains(REDACTED),
                "expected redaction for {sample}, got {out}"
            );
        }
        assert_eq!(
            redact_provider_credentials("ordinary text with tokens=42 and sk-short"),
            "ordinary text with tokens=42 and sk-short"
        );
    }

    #[test]
    fn sanitizes_json_sensitive_keys_preserving_token_counts() {
        let input = json!({
            "inputTokens": 42,
            "total_tokens": 100,
            "accessToken": "secret-val",
            "api_key": "should-drop",
            "nestedJson": "{\"password\":\"nope\",\"safe\":\"ok\",\"jwt\":\"eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyIn0.sig123\"}",
            "note": "Bearer my-secret-token"
        });
        let (out, changed) = sanitize_json_value(&input).unwrap();
        assert!(changed);
        let obj = out.as_object().unwrap();
        assert_eq!(obj.get("inputTokens"), Some(&json!(42)));
        assert_eq!(obj.get("total_tokens"), Some(&json!(100)));
        assert!(!obj.contains_key("accessToken"));
        assert!(!obj.contains_key("api_key"));
        assert_eq!(obj.get("note"), Some(&json!("[redacted]")));
        let nested: Value =
            serde_json::from_str(obj.get("nestedJson").unwrap().as_str().unwrap()).unwrap();
        assert!(!nested.as_object().unwrap().contains_key("password"));
        assert_eq!(nested.get("safe"), Some(&json!("ok")));
        assert_eq!(nested.get("jwt"), Some(&json!("[redacted]")));
    }

    #[test]
    fn streaming_redactor_blocks_split_jwt_at_every_boundary() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_-";
        let full = format!("prefix {jwt} suffix");
        for split in 1..full.len() {
            let mut redactor = StreamingCredentialRedactor::new();
            let mut out = String::new();
            out.push_str(&redactor.write(&full[..split]));
            assert!(
                !out.contains("eyJhb"),
                "leaked JWT header at split {split}: {out}"
            );
            out.push_str(&redactor.write(&full[split..]));
            out.push_str(&redactor.flush());
            assert_eq!(out, "prefix [redacted] suffix", "failed at split {split}");
        }
    }

    #[test]
    fn streaming_redactor_handles_char_by_char_tokens_and_long_jwt() {
        let secrets = [
            "Bearer abcdef123456",
            "sk-ant-abc123456789",
            "sk-1234567890abcdef1234",
            "ghp_1234567890abcdefghij1234",
            "AIzaSyA12345678901234567890123456789012",
        ];
        for secret in secrets {
            let line = format!("val={secret} done");
            let mut redactor = StreamingCredentialRedactor::new();
            let mut out = String::new();
            for ch in line.chars() {
                let mut buf = [0u8; 4];
                out.push_str(&redactor.write(ch.encode_utf8(&mut buf)));
            }
            out.push_str(&redactor.flush());
            assert_eq!(
                out, "val=[redacted] done",
                "failed char-by-char for {secret}"
            );
        }

        let huge_jwt = format!("eyJ{}", "a".repeat(600));
        let mut redactor = StreamingCredentialRedactor::new();
        let mut out = redactor.write(&format!("tok={huge_jwt}"));
        out.push_str(&redactor.write("moretoken end"));
        out.push_str(&redactor.flush());
        assert_eq!(out, "tok=[redacted] end");
    }
}
