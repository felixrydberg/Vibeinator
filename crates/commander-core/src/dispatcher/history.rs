use super::*;
pub(super) fn turn_row(r: &Row) -> Result<CommanderTurn> {
    let meta: Value = json_col(r, "metadata_json")?;
    Ok(CommanderTurn {
        id: r.get("id")?,
        task_id: r.get("task_id")?,
        ordinal: r.get("ordinal")?,
        provider: enum_col(r, "provider").unwrap_or(CommanderTurnProvider::Unknown),
        model: r.get("model")?,
        reasoning_effort: meta["reasoningEffort"]
            .as_str()
            .and_then(|v| v.parse().ok()),
        used: serde_json::from_value(meta["used"].clone())?,
        session_ref: r.get("session_ref")?,
        permission_profile: enum_col(r, "permission_profile")?,
        pinned_instruction: r.get("pinned_instruction")?,
        pinned_path: r.get("pinned_path")?,
        execution_root: r.get("execution_root")?,
        finish_verdict: enum_col(r, "finish_verdict").unwrap_or(None),
        finish_evidence: r.get("finish_evidence")?,
        delivery_state: enum_col(r, "delivery_state")?,
        outcome: enum_col(r, "outcome")?,
        reconciled_as_delivered: r
            .get::<_, String>("resolution")
            .ok()
            .filter(|v| v == "delivered")
            .map(|_| true),
        started_at: r.get("started_at")?,
        finished_at: r.get("finished_at")?,
    })
}
pub(super) fn turn_by_id(db: &Connection, id: &str) -> Result<CommanderTurn> {
    query(db, "SELECT * FROM turns WHERE id=?", [id], turn_row)?
        .pop()
        .ok_or_else(|| fault("TURN_NOT_FOUND", "Turn was not found."))
}
pub(super) fn summary(db: &Connection, scope: Scope) -> Result<CommanderSummary> {
    scope_project(db, &scope)?;
    let mut s = CommanderSummary {
        scope,
        revision: None,
        content: None,
        updated_at: None,
    };
    db.query_row("SELECT s.revision,s.content,s.created_at FROM summary_heads h JOIN summaries s ON h.summary_id=s.id WHERE h.scope_kind=? AND h.scope_id=?",params![name(s.scope.kind),s.scope.id],|r|{
 s.revision=r.get(0)?;s.content=r.get(1)?;s.updated_at=r.get(2)?; Ok(())
 }).optional()?;
    Ok(s)
}
fn message(r: &Row) -> Result<CommanderMessage> {
    let issue = json_col::<Value>(r, "metadata_json")
        .ok()
        .and_then(|meta| meta.get("githubIssue").cloned())
        .and_then(|v| serde_json::from_value(v).ok());
    Ok(CommanderMessage {
        id: r.get("id")?,
        task_id: r.get("task_id")?,
        turn_id: r.get("turn_id")?,
        ordinal: r.get("ordinal")?,
        role: enum_col(r, "role")?,
        content: r.get("content")?,
        content_parts: None,
        issue,
        created_at: r.get("created_at")?,
    })
}
fn event(r: &Row) -> Result<CommanderStoredEvent> {
    Ok(CommanderStoredEvent {
        sequence: r.get("sequence")?,
        project_id: r.get("project_id")?,
        request_id: r.get("request_id")?,
        turn_id: r.get("turn_id")?,
        kind: r.get("kind")?,
        payload: json_col(r, "payload_json")?,
        at: r.get("created_at")?,
        history_layer: enum_col(r, "history_layer")?,
        source_kind: r.get("source_kind")?,
        source_id: r.get("source_id")?,
        source_sequence: r.get("source_sequence")?,
    })
}
fn parts(db: &Connection, task: &str, messages: &mut [CommanderMessage]) -> Result<()> {
    let mut targets: HashMap<_, _> = messages
        .iter_mut()
        .filter(|m| m.role == CommanderMessageRole::Assistant)
        .filter_map(|m| Some((m.turn_id.clone()?, m)))
        .collect();
    if targets.is_empty() {
        return Ok(());
    }
    let keys: Vec<_> = targets.keys().cloned().collect();
    let mut statement=db.prepare("SELECT turn_id,payload_json FROM events WHERE task_id=? AND turn_id IN (SELECT value FROM json_each(?)) AND kind IN ('turn.text.delta','turn.text.part') ORDER BY sequence")?;
    let mut rows = statement.query(params![task, json!(keys).to_string()])?;
    while let Some(row) = rows.next()? {
        let turn: String = row.get(0)?;
        let e: Value = json_col(row, "payload_json")?;
        let Some(id) = e["partId"].as_str() else {
            if let Some(m) = targets.remove(&turn) {
                m.content_parts = None;
            }
            continue;
        };
        let Some(m) = targets.get_mut(&turn) else {
            continue;
        };
        let parts = m.content_parts.get_or_insert_default();
        let idx = parts.iter().position(|p| p.id == id).unwrap_or_else(|| {
            parts.push(CommanderMessagePart {
                id: id.into(),
                text: String::new(),
                complete: false,
            });
            parts.len() - 1
        });
        let part = &mut parts[idx];
        part.text.push_str(e["text"].as_str().unwrap_or_default());
        part.complete |= e["state"] == "completed";
    }
    for m in targets.values_mut() {
        if m.content_parts
            .as_ref()
            .is_some_and(|p| p.iter().map(|p| p.text.as_str()).collect::<String>() != m.content)
        {
            m.content_parts = None;
        }
    }
    Ok(())
}

pub(super) fn tokens(value: Option<f64>) -> Option<u64> {
    value
        .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= MAX_SAFE_INTEGER as f64)
        .map(|n| n as u64)
}
fn task_usage(db: &Connection, id: &str) -> Result<Box<CommanderTaskUsage>> {
    Ok(db.query_row(
        "WITH per_turn AS (
      SELECT t.id, COALESCE(
        MAX(u.value) FILTER (WHERE u.metric='totalTokens'),
        MAX(u.value) FILTER (WHERE u.metric='tokens'),
        MAX(u.value) FILTER (WHERE u.metric='inputTokens') +
          MAX(u.value) FILTER (WHERE u.metric='outputTokens')
      ) AS tokens,
      MAX(u.value) FILTER (WHERE u.metric='inputTokens') AS input,
      MAX(u.value) FILTER (WHERE u.metric='outputTokens') AS output,
      MAX(u.value) FILTER (WHERE u.metric='cachedInputTokens') AS cached_input,
      t.outcome AS outcome, t.started_at AS started_at, t.finished_at AS finished_at
      FROM turns t LEFT JOIN usage u
        ON u.task_id=t.task_id AND u.turn_id=t.id AND u.unit='tokens'
      WHERE t.task_id=? OR t.task_id IN (
        SELECT p.task_id FROM workflows w JOIN workflow_plans p ON p.workflow_id=w.id
        WHERE w.active_task_id=?
      ) GROUP BY t.id
    )
    SELECT COUNT(*) AS turns, COUNT(tokens) AS reported, SUM(tokens) AS tokens,
      COUNT(input) AS input_reported, SUM(input) AS input_tokens,
      COUNT(output) AS output_reported, SUM(output) AS output_tokens,
      COUNT(cached_input) AS cached_input_reported, SUM(cached_input) AS cached_input_tokens,
      COUNT(output) FILTER (WHERE outcome='completed' AND julianday(started_at) IS NOT NULL
        AND julianday(finished_at) IS NOT NULL AND julianday(finished_at)>julianday(started_at)
        AND output IS NOT NULL)
        AS output_rate_reported,
      SUM(output) FILTER (WHERE outcome='completed' AND julianday(started_at) IS NOT NULL
        AND julianday(finished_at) IS NOT NULL AND julianday(finished_at)>julianday(started_at)
        AND output IS NOT NULL)
        AS output_rate_tokens,
      SUM(ROUND((julianday(finished_at)-julianday(started_at))*86400000.0))
        FILTER (WHERE outcome='completed' AND julianday(started_at) IS NOT NULL
          AND julianday(finished_at) IS NOT NULL AND julianday(finished_at)>julianday(started_at)
          AND output IS NOT NULL)
        AS output_rate_milliseconds
    FROM per_turn",
        params![id, id],
        |r| {
            let metric = |count: &str, amount: &str| -> rusqlite::Result<_> {
                Ok(CommanderTaskUsageMetric {
                    tokens: tokens(r.get(amount)?),
                    reported_turns: r.get(count)?,
                })
            };
            let turn_count = r.get("turns")?;
            let measured_turns: u64 = r.get("output_rate_reported")?;
            let ms: Option<f64> = r.get("output_rate_milliseconds")?;
            let output_rate = match (tokens(r.get("output_rate_tokens")?), ms) {
                (Some(output), Some(ms)) if measured_turns > 0 && ms > 0.0 => {
                    Some(CommanderTaskOutputRate {
                        tokens_per_second: output as f64 * 1000.0 / ms,
                        measured_turns,
                    })
                }
                _ => None,
            };
            Ok(Box::new(CommanderTaskUsage {
                turn_count,
                reported_turns: r.get("reported")?,
                total_tokens: if turn_count == 0 {
                    Some(0)
                } else {
                    tokens(r.get("tokens")?)
                },
                input: metric("input_reported", "input_tokens")?,
                output: metric("output_reported", "output_tokens")?,
                cached_input: metric("cached_input_reported", "cached_input_tokens")?,
                output_rate,
            }))
        },
    )?)
}

fn agents(db: &Connection, task: &str) -> Result<(Vec<CommanderSubagent>, bool)> {
    let mut rows=query(db,"SELECT e.payload_json,t.id,t.provider,t.delivery_state FROM events e JOIN turns t ON t.id=e.turn_id AND t.task_id=e.task_id WHERE e.task_id=? AND e.kind='turn.subagent' AND e.history_layer='commander' AND t.provider IN ('codex','claude') ORDER BY e.sequence DESC LIMIT 257",[task],|r|Ok((json_col::<Value>(r,"payload_json")?,r.get::<_,String>(1)?,enum_col(r,"provider")?,r.get::<_,String>(3)?)))?;
    let truncated = rows.len() > 256;
    rows.truncate(256);
    let mut agents: Vec<CommanderSubagent> = vec![];
    for (e, turn_id, provider, delivery) in rows.into_iter().rev() {
        let Some(ProviderEvent::Subagent { agent }) =
            parse_provider_event(&json!({"type":"subagent","agent":e["agent"]}))
        else {
            continue;
        };
        let id = e["agent"]["id"].as_str().unwrap_or_default();
        let idx = agents
            .iter()
            .position(|a| a.id == id && a.provider == provider)
            .unwrap_or_else(|| {
                agents.push(CommanderSubagent {
                    id: id.into(),
                    provider,
                    turn_id,
                    name: None,
                    state: CommanderSubagentState::Unknown,
                    messages: vec![],
                });
                agents.len() - 1
            });
        let current = &mut agents[idx];
        if let ProviderSubagent::Message { role, text, .. } = agent {
            let item = CommanderSubagentMessage { role, text };
            if current.messages.last() != Some(&item) {
                current.messages.push(item)
            }
        } else {
            if let Some(name) = e["agent"]["name"].as_str() {
                current.name = Some(name.into())
            }
            current.state = if delivery != "submitting" && e["agent"]["state"] == "started" {
                CommanderSubagentState::Unknown
            } else {
                serde_json::from_value(e["agent"]["state"].clone())?
            };
        }
    }
    agents.reverse();
    Ok((agents, truncated))
}
impl Commander {
    pub(super) fn history(&self, cmd: C) -> Result<V> {
        let db = self.db();
        match cmd{
 C::TasksGet{task_id:t}=>Ok(V::Task{
 task:task(&db,&t)?.into(),messages:None,
 turns:Some(query(&db,"SELECT t.*,r.resolution FROM turns t LEFT JOIN reconciliation r ON r.turn_id=t.id WHERE t.task_id=? ORDER BY ordinal",[&t],turn_row)?),token_usage:Some(task_usage(&db,&t)?),workflow:workflows::view(&db,&t)?.map(Box::new)}),
 C::TasksUsage{task_id:t}=>{task(&db,&t)?;Ok(V::TokenUsage{token_usage:task_usage(&db,&t)?})}
 C::HistoryGet{task_id:t,after_ordinal,limit}=>{
 task(&db,&t)?;
 let n=limit.unwrap_or(100);
 let mut messages=query(&db,"SELECT * FROM messages WHERE task_id=? AND ordinal>? ORDER BY ordinal LIMIT ?",params![t,after_ordinal.unwrap_or_default(),n+1],message)?;
 let next_after_ordinal=if messages.len()>n as usize{messages.pop();messages.last().map(|m|m.ordinal)}else{None};
 parts(&db,&t,&mut messages)?;
 Ok(V::MessagesPage{messages,next_after_ordinal})
 }
 C::HistorySearch{project_id,query:q,limit}=>{
 project(&db,&project_id)?;
 let terms=q.split_whitespace().map(|s|format!("\"{}\"",s.replace('"',"\"\""))).collect::<Vec<_>>().join(" AND ");
 let messages=if terms.is_empty(){vec![]}else{query(&db,"SELECT m.* FROM history_fts JOIN history_search_documents h ON h.id=history_fts.rowid JOIN messages m ON m.id=h.record_id JOIN tasks t ON t.id=m.task_id WHERE t.project_id=? AND h.record_type='message' AND history_fts MATCH ? ORDER BY m.created_at DESC,m.ordinal DESC LIMIT ?",params![project_id,terms,limit.unwrap_or(100)],message)?};
 Ok(V::Messages{messages})
 }
 C::EventsGet{task_id:t,after_sequence,request_id,limit}=>{
 task(&db,&t)?;
 let n=limit.unwrap_or(200);
 let mut events=query(&db,"SELECT * FROM events WHERE task_id=?1 AND sequence>?2 AND (?3 IS NULL OR request_id=?3) ORDER BY sequence LIMIT ?4",params![t,after_sequence.unwrap_or_default(),request_id,n+1],event)?;
 let next_after_sequence=if events.len()>n as usize{events.pop();events.last().map(|e|e.sequence)}else{None};
 Ok(V::Events{events,next_after_sequence})
 }
 C::SummariesGet{scope}=>Ok(V::Summary{summary:summary(&db,scope)?}),
 C::PanelsGet{panel_id}=>panels::read(&db,&panel_id),
 C::PanelsList{project_id}=>{
 project(&db,&project_id)?;
 Ok(V::Panels{panels:query(&db,"SELECT * FROM panels WHERE project_id=? ORDER BY created_at DESC,id",[project_id],panels::panel_row)?})
 }
 C::ArtifactsList{task_id:t,turn_id}=>{
 task(&db,&t)?;
 Ok(V::Artifacts{artifacts:query(&db,"SELECT * FROM turn_artifacts WHERE task_id=?1 AND (?2 IS NULL OR turn_id=?2) ORDER BY created_at DESC,id",params![t,turn_id],|r|Ok(CommanderTurnArtifact{
id: r.get("id")?,
turn_id: r.get("turn_id")?,
task_id: r.get("task_id")?,
kind: enum_col(r,"kind")?,
path_or_url: r.get("path_or_url")?,
label: r.get("label")?,
source: enum_col(r,"source")?,
created_at: r.get("created_at")?,
 }))?})
 }
 C::TasksOverview{ref task_id}|C::TasksDiff{ref task_id,..}|C::DecisionsGet{ref task_id}=>{
 let t=task(&db,task_id)?;
 let p=project(&db,&t.project_id)?;
 let local=exists(&db,"SELECT 1 FROM events WHERE project_id=? AND task_id IS NULL AND kind='project.created' AND history_layer='commander'",[&p.id])?;
 drop(db);
 let cwd=if local{Some(absolute(root(&t,&p))?)}else{None};
 match cmd{
 C::TasksDiff{path,..}=>Ok(V::Diff{diff:block_on(crate::git_summary::git_diff(cwd.ok_or_else(||fault("GIT_UNAVAILABLE","Git is unavailable for imported projects."))?,&path)).map_err(|_|fault("DIFF_UNAVAILABLE","Could not load this diff. Refresh the task overview."))?}),
 C::DecisionsGet{..}=>{
 let log=cwd.map(crate::evidence::read_decision_log);
 Ok(V::Decisions{source_path:log.as_ref().and_then(|l|l.source_path.clone()),decisions:log.map(|l|l.decisions).unwrap_or_default()})
 }
 _=>{
 let git=cwd.map(|c|block_on(crate::git_summary::git_summary(c))).unwrap_or(CommanderGitSummary::Unavailable);
 let (subagents,truncated)=agents(&self.db(),&t.id)?;
 Ok(V::Overview{overview:CommanderTaskOverview{git,subagents,truncated}})
 }
 }
 }
 _=>unreachable!()
 }
    }
}
