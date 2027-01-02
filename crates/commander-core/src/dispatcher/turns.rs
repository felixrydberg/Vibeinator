use super::*;
use workflows::WorkflowTurn;
use ProviderRunEvidence as Evidence;
use ProviderRunOutcome as Outcome;

struct Request {
    task: String,
    source: Option<String>,
    resume: bool,
    continuing: bool,
    provider: ProviderId,
    model: Option<String>,
    effort: Option<ProviderReasoningEffort>,
    prompt: String,
    display_prompt: Option<String>,
    github_issue: Option<CommanderMessageIssue>,
    recall: Option<String>,
}
impl Request {
    fn parse(db: &Connection, c: C) -> Result<Self> {
        let resume = matches!(c, C::TurnsResume { .. });
        let continuing = matches!(c, C::TurnsContinue { .. });
        let (task, source, provider, model, effort, prompt, display_prompt, github_issue, recall) =
            match c {
                C::TurnsStart {
                    task_id,
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                    display_prompt,
                    github_issue,
                    recall_handoff_id,
                } => (
                    task_id,
                    None,
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                    display_prompt,
                    github_issue,
                    recall_handoff_id,
                ),
                C::TurnsContinue {
                    task_id,
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                    recall_handoff_id,
                } => (
                    task_id,
                    None,
                    provider,
                    model,
                    reasoning_effort,
                    prompt
                        .map(|s| s.trim().to_owned())
                        .filter(|p| !p.is_empty())
                        .unwrap_or_else(|| {
                            "Check the finish condition and make the next bounded change.".into()
                        }),
                    None,
                    None,
                    recall_handoff_id,
                ),
                C::TurnsResume {
                    task_id,
                    source_turn_id,
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                } => (
                    task_id,
                    Some(source_turn_id),
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                    None,
                    None,
                    None,
                ),
                C::TurnsHandoff {
                    source_turn_id,
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                } => (
                    turn_by_id(db, &source_turn_id)?.task_id,
                    Some(source_turn_id),
                    provider,
                    model,
                    reasoning_effort,
                    prompt,
                    None,
                    None,
                    None,
                ),
                _ => unreachable!(),
            };
        Ok(Self {
            task,
            source,
            resume,
            continuing,
            provider,
            model,
            effort,
            prompt,
            display_prompt,
            github_issue,
            recall,
        })
    }
    fn validate_source(&self, db: &Connection) -> Result<Option<String>> {
        if let Some(id) = &self.source {
            let src = turn_by_id(db, id)?;
            ensure(
                src.task_id == self.task,
                "TURN_NOT_FOUND",
                "Source turn was not found for this task.",
            )?;
            ensure(
                !exists(
                    db,
                    "SELECT 1 FROM turns WHERE task_id=? AND ordinal>?",
                    params![self.task, src.ordinal],
                )?,
                "STALE_SOURCE_TURN",
                "Only the latest task turn can be resumed or handed off.",
            )?;
        }
        let unresolved=query(db,"SELECT t.id,r.resolution,t.outcome,EXISTS(SELECT 1 FROM turns later WHERE later.task_id=t.task_id AND later.ordinal>t.ordinal AND later.outcome='completed')
 FROM turns t LEFT JOIN reconciliation r ON r.turn_id=t.id WHERE t.task_id=? AND (t.outcome='uncertain' OR t.delivery_state='uncertain' OR (t.outcome IS NULL AND t.delivery_state!='not-started')) ORDER BY t.ordinal DESC",[&self.task],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,bool>(3)?)))?;
        for (id, resolution, outcome, continued) in unresolved {
            ensure(
                resolution.is_some(),
                "RECONCILIATION_REQUIRED",
                format!("Turn {id} has uncertain delivery. Reconcile it before continuing."),
            )?;
            ensure(
                self.source.is_some() || outcome.is_some() || continued,
                "RESUME_OR_HANDOFF_REQUIRED",
                format!("Turn {id} was reconciled as delivered. Continue with Resume or Handoff."),
            )?;
        }
        if !self.resume {
            return Ok(None);
        }
        let id = self.source.as_ref().expect("resume source");
        let src = turn_by_id(db, id)?;
        ensure(src.provider!=CommanderTurnProvider::Unknown&&!exists(db,"SELECT 1 FROM turns WHERE id=? AND (json_extract(metadata_json,'$.imported')=1 OR json_extract(metadata_json,'$.resumeAllowed')=0)",[id])?,"HISTORICAL_SESSION","Imported historical sessions cannot be resumed.")?;
        ensure(src.provider==self.provider.into()&&src.session_ref.as_ref().is_some_and(|s|!s.is_empty())&&exists(db,"SELECT 1 FROM provider_sessions WHERE task_id=? AND provider=? AND native_session_id=? AND historical_only=0 AND json_extract(metadata_json,'$.lastTurnId')=?",params![self.task,self.provider.as_str(),src.session_ref,id])?,"SESSION_NOT_RESUMABLE","This turn has no resumable session for the selected provider.")?;
        Ok(src.session_ref)
    }
    fn validate_probe(&self, p: &ProviderProbe) -> Result<()> {
        ensure(
            p.provider == self.provider && is_provider_probe(&json!(p)),
            "PROVIDER_PROTOCOL",
            "Provider probe returned invalid data.",
        )?;
        ensure(
            p.installed,
            "PROVIDER_NOT_INSTALLED",
            format!(
                "{} CLI is not installed or could not be verified.",
                p.provider
            ),
        )?;
        ensure(
            p.authentication != ProviderAuthenticationStatus::Unauthenticated,
            "PROVIDER_UNAUTHENTICATED",
            format!("{} CLI is not authenticated.", p.provider),
        )?;
        ensure(
            !self.resume || p.capabilities.resume,
            "RESUME_UNSUPPORTED",
            format!("{} does not support session resume.", p.provider),
        )?;
        if let Some(model) = &self.model {
            ensure(
                validate_provider_model(p.provider, model, &p.models),
                "MODEL_UNSUPPORTED",
                format!("{model} is not a supported {} model.", p.provider),
            )?;
        }
        if let Some(e) = self.effort {
            let supported = p
                .capabilities
                .reasoning_efforts
                .as_ref()
                .is_some_and(|v| v.contains(&e));
            let alias = p
                .capabilities
                .model_aliases
                .iter()
                .flatten()
                .filter_map(|a| a.effort_models.as_ref()?.get(&e))
                .any(|m| Some(m) == self.model.as_ref());
            ensure(
                supported && (p.provider != ProviderId::Antigravity || alias),
                "REASONING_EFFORT_UNSUPPORTED",
                format!("{e} reasoning effort is not supported by {}.", p.provider),
            )?;
        }
        Ok(())
    }
}

struct Stream<'a> {
    request: &'a str,
    project: &'a str,
    task: &'a str,
    turn: &'a str,
    message: &'a str,
    provider: ProviderId,
}
impl Stream<'_> {
    fn append(
        &self,
        db: &Connection,
        events: &mut Vec<CommanderEvent>,
        mut e: Value,
    ) -> Result<u64> {
        e["projectId"] = json!(self.project);
        e["taskId"] = json!(self.task);
        e["turnId"] = json!(self.turn);
        append(db, events, self.request, e)
    }
    fn session(&self, db: &Connection, session: &str) -> Result<()> {
        ensure(
            redact(session) == session,
            "SENSITIVE_INPUT",
            "Unsafe session identifier.",
        )?;
        let sid = format!("session:{}:{}", self.provider, hash(session));
        let at = now();
        db.execute(
            "UPDATE turns SET session_ref=? WHERE id=?",
            params![session, self.turn],
        )?;
        db.execute("INSERT INTO provider_sessions(id,provider,native_session_id,project_id,task_id,metadata_json,provenance,historical_only,first_seen_at,last_seen_at) VALUES (?,?,?,?,?,?,'created',0,?,?)
 ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,project_id=excluded.project_id,last_seen_at=excluded.last_seen_at,metadata_json=excluded.metadata_json",params![sid,self.provider.as_str(),session,self.project,self.task,json!({"lastTurnId":self.turn}).to_string(),at,at])?;
        Ok(())
    }
    fn record(
        &self,
        db: &Connection,
        events: &mut Vec<CommanderEvent>,
        event: &ProviderEvent,
    ) -> Result<()> {
        use ProviderEvent::*;
        let mut payload = json!(event);
        let kind = match event {
            TextDelta { text, .. } => {
                if text.is_empty() {
                    return Ok(());
                }
                ensure(
                    db.execute(
                        "UPDATE messages SET content=content||? WHERE id=?",
                        params![text, self.message],
                    )? == 1,
                    "MESSAGE_NOT_FOUND",
                    "Assistant stream message was not found.",
                )?;
                "turn.text.delta"
            }
            TextPart { .. } => "turn.text.part",
            Session { session_id } => {
                self.session(db, session_id)?;
                "turn.session"
            }
            Route {
                model,
                reasoning_effort,
            } => {
                db.execute(
                    "UPDATE turns SET metadata_json=json_set(metadata_json,'$.used',json(?)) WHERE id=?",
                    params![
                        json!({"model":model,"reasoningEffort":reasoning_effort}).to_string(),
                        self.turn
                    ],
                )?;
                "turn.route"
            }
            Status { .. } => "turn.status",
            Subagent { .. } => "turn.subagent",
            Tool { kind, .. } => {
                payload.as_object_mut().unwrap().remove("kind");
                payload["activity"] = json!(kind);
                "turn.activity"
            }
            Approval { .. } => "turn.approval",
            Result { .. } => "turn.result",
            Usage { .. } => "turn.usage",
        };
        payload["type"] = json!(kind);
        let seq = self.append(db, events, payload)?;
        if let Usage { usage }
        | Result {
            usage: Some(usage), ..
        } = event
        {
            for (metric, n) in json!(usage).as_object().unwrap() {
                let Some(value) = n.as_u64().filter(|n| *n <= MAX_SAFE_INTEGER) else {
                    continue;
                };
                db.execute("INSERT INTO usage(id,provider,task_id,turn_id,metric,value,unit,evidence_json,observed_at) VALUES(?,?,?,?,?,?,'tokens',?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,evidence_json=excluded.evidence_json,observed_at=excluded.observed_at",params![format!("turn-usage:{}:{metric}",self.turn),self.provider.as_str(),self.task,self.turn,metric,value,json!({"eventSeq":seq}).to_string(),now()])?;
            }
        }
        Ok(())
    }
}

/// The task sandbox a turn ran in, or `None` for the host.
pub(super) fn sandbox_of(db: &Connection, turn: Option<&str>) -> Result<Option<String>> {
    Ok(db.query_row(
        "SELECT json_extract(metadata_json,'$.sandboxId') FROM turns WHERE id=?",
        [turn],
        |r| r.get(0),
    )?)
}

impl Commander {
    pub(super) fn start_turn(
        &self,
        req: &str,
        cmd: C,
        cancel: &AtomicBool,
        mut hook: Option<&mut WorkflowTurn<'_>>,
    ) -> Result<V> {
        let fingerprint = hash(serde_json::to_string(&cmd)?);
        let request = {
            let db = self.db();
            if let Some((turn, key)) = query(
                &db,
                "SELECT * FROM turns WHERE request_id=?",
                [req],
                |row| Ok((turn_row(row)?, json_col::<Value>(row, "metadata_json")?)),
            )?
            .pop()
            {
                if key["requestFingerprint"] != fingerprint {
                    return Err(conflict());
                }
                return Ok(V::Turn {
                    task: task(&db, &turn.task_id)?.into(),
                    turn: turn.into(),
                    assistant_text: None,
                    handoff: None,
                    summary_refresh: None,
                });
            }
            Request::parse(&db, cmd)?
        };
        let (task_info, p) = self.task_project(&request.task)?;
        let cwd = root(&task_info, &p);
        absolute(cwd)?;
        let permit = hook
            .as_ref()
            .map_or(task_info.permission_profile, |h| h.permission);
        let slot = self.reserve(&p, cwd, hook.is_none().then_some(&task_info))?;
        let session_id = request.validate_source(&self.db())?;
        ensure(
            task_info.status != CommanderTaskStatus::Completed,
            "TASK_COMPLETED",
            "Completed tasks cannot start new provider turns.",
        )?;
        ensure(
            hook.as_ref().is_none_or(|h| h.root == cwd),
            "WORKSPACE_CHANGED",
            "Task workspace changed. Review the plan before continuing.",
        )?;
        let provider = request.provider;
        let (_lease, guest) =
            crate::sandbox::turn_target(&self.home, &task_info, std::path::Path::new(&p.root_path))
                .map_err(|e| fault("SANDBOX_UNAVAILABLE", e))?;
        // Checked under the lease: a sandbox may have appeared since the quota check.
        ensure(
            guest.is_none() || hook.as_ref().is_none_or(|h| !h.host_only),
            "SANDBOX_UNAVAILABLE",
            "Sandboxed threads do not use host-quota fallbacks.",
        )?;
        let sandbox_id = guest.as_ref().map(|vm| vm.id.to_string());
        if request.resume {
            ensure(
                sandbox_of(&self.db(), request.source.as_deref())? == sandbox_id,
                "SESSION_NOT_RESUMABLE",
                "The execution environment changed. Use a fresh handoff.",
            )?;
        }
        let (providers, executable): (&dyn crate::providers::ProviderApi, Option<String>) =
            match &guest {
                Some(vm) => (vm, None),
                None => (self.providers.as_ref(), self.executable(provider)?),
            };
        let probe = providers.probe_provider(provider, executable.as_deref());
        if let Some(vm) = &guest {
            ensure(
                probe.installed,
                "PROVIDER_NOT_INSTALLED",
                format!(
                    "Install {provider} inside sandbox {} or select a suitable sandbox kit.",
                    vm.name()
                ),
            )?;
            ensure(
                probe.authentication == ProviderAuthenticationStatus::Authenticated,
                "PROVIDER_UNAUTHENTICATED",
                format!(
                    "Verify {provider} authentication through the sbx secret proxy for {}.",
                    vm.name()
                ),
            )?;
        }
        request.validate_probe(&probe)?;
        let tid = id();
        let message = id();
        let mut dispatch = request.prompt.clone();
        let mut handoff = None;
        if !request.resume && request.source.is_some() {
            let prepared = self
                .context
                .prepare_handoff(
                    &self.db(),
                    HandoffInput {
                        request_id: req.into(),
                        task_id: request.task.clone(),
                        current_request: dispatch,
                        target_provider: Some(provider),
                        target_model: request.model.clone(),
                        prospective_turn_id: Some(tid.clone()),
                        source_turn_id: request.source.clone(),
                        max_chars: None,
                    },
                )
                .map_err(context_error)?;
            dispatch = prepared.dispatch_text.clone().flatten().ok_or_else(|| {
                fault(
                    "HANDOFF_BUDGET",
                    "The handoff packet does not fit the provider input budget.",
                )
            })?;
            handoff = Some(Box::new(prepared));
        } else if let Some(recall) = &request.recall {
            let packet:String=self.db().query_row("SELECT packet_json FROM handoffs h JOIN tasks t ON t.id=h.task_id WHERE h.id=? AND t.project_id=?",params![recall,p.id],|r|r.get(0)).optional()?.ok_or_else(||fault("RECALL_NOT_FOUND","Recall packet was not found for this project."))?;
            dispatch = format!(
                "[Commander bounded recall]\n{}\n[End bounded recall]\n\n{dispatch}",
                redact(&packet)
            );
        }
        let condition = task_info.finish_condition.trim();
        let finish = request.continuing || !condition.is_empty();
        if finish {
            let text = if condition.is_empty() {
                "No explicit finish condition recorded on this task."
            } else {
                condition
            };
            dispatch=format!("[Task finish condition: {text}]\nReport FINISH_VERDICT: met|not-met|inconclusive and FINISH_EVIDENCE: <one-line evidence> at the end of your reply.\n\n{dispatch}");
        }
        let pinned = apply_pinned_preamble(
            &dispatch,
            &task_info.pinned_instruction,
            task_info.pinned_path.as_deref(),
        );
        let stream = Stream {
            request: hook.as_ref().map_or(req, |h| h.request),
            project: &p.id,
            task: &request.task,
            turn: &tid,
            message: &message,
            provider,
        };
        self.write(|db,events|{
 slot.check(db)?;
 if exists(db,"SELECT 1 FROM turns WHERE request_id=?",[req])?{return Err(conflict())}
 let current=task(db,&request.task)?;
 let project=project(db,&current.project_id)?;
 ensure(root(&current,&project)==cwd&&current.permission_profile==task_info.permission_profile&&current.status!=CommanderTaskStatus::Completed,"WORKSPACE_CHANGED","Task workspace changed. Review the plan before continuing.")?;
 request.validate_source(db)?;
 let meta=json!({"requestFingerprint":fingerprint,"reasoningEffort":request.effort,"workflow":hook.is_some(),"sandboxId":sandbox_id});
 db.execute("INSERT INTO turns(id,task_id,ordinal,request_id,provider,model,permission_profile,pinned_instruction,pinned_path,execution_root,dispatch_text,delivery_state,metadata_json)
 SELECT ?,?,COALESCE(MAX(ordinal),0)+1,?,?,?,?,?,?,?,?,'not-started',? FROM turns WHERE task_id=?",params![tid,request.task,req,provider.as_str(),request.model,permit.as_str(),pinned.preamble,pinned.resolved_path,cwd,pinned.dispatch_text,meta.to_string(),request.task])?;
 let at=now();
 let first:u64=db.query_row("SELECT COALESCE(MAX(ordinal),0)+1 FROM messages WHERE task_id=?",[&request.task],|r|r.get(0))?;
 let display_prompt=hook.as_ref().and_then(|h|h.display_prompt.as_deref()).or(request.display_prompt.as_deref());
 let github_issue=hook.as_ref().and_then(|h|h.github_issue.as_ref()).or(request.github_issue.as_ref());
 let displayed=match display_prompt{
 Some("") if github_issue.is_none()=>request.prompt.as_str(),
 Some(s)=>s,
 None=>request.prompt.as_str(),
 };
 let msg_meta=match github_issue{
 Some(issue)=>json!({"githubIssue":issue}),
 None=>json!({}),
 };
 db.execute("INSERT INTO messages(id,task_id,turn_id,ordinal,role,content,metadata_json,created_at) VALUES (?1,?2,?3,?4,'user',?5,?6,?7),(?8,?2,?3,?4+1,'assistant','','{}',?7)",params![id(),request.task,tid,first,displayed,msg_meta.to_string(),at,message])?;
 stream.append(db,events,json!({"type":"turn.prepared","provider":provider,"model":request.model}))?;
 if let Some(h)=hook.as_mut(){
 ensure(!cancel.load(Ordering::Acquire),"CANCELLED","Cancelled.")?;
 (h.prepared)(db,&tid,probe.capabilities.resume)?;
 }
 Ok(())
 })?;
        if cancel.load(Ordering::Acquire) {
            self.stop(req, &tid)?;
        }
        let submitted=self.write(|db,_|{
 slot.check(db)?;
 if cancel.load(Ordering::Acquire)||stopped(db,&tid)?{return Ok(false)}
 ensure(db.execute("UPDATE turns SET delivery_state='submitting',started_at=? WHERE id=? AND delivery_state='not-started' AND outcome IS NULL",params![now(),tid])?==1,"STALE_TURN","Turn is no longer prepared.")?;
 if let Some(h)=&handoff{db.execute("UPDATE handoffs SET target_provider=?,target_model=?,status='uncertain' WHERE id=?",params![provider.as_str(),request.model,h.id])?;}
 Ok(true)
 })?;

        let mut text_seen = false;
        let mut terminal = false;
        let mut changed = false;
        let mut tool_failed = false;
        let mut targets = Vec::new();
        let mut commit_failed = false;
        let mut result = ProviderRunResult {
            provider,
            outcome: if submitted {
                Outcome::Uncertain
            } else {
                Outcome::Cancelled
            },
            evidence: if submitted {
                Evidence::MissingTerminalRecord
            } else {
                Evidence::Signal
            },
            session_id: None,
            exit_code: None,
            quota_exhausted: None,
            message: None,
        };
        if submitted {
            // Hidden planners and panel seats stay read-only and never ask.
            let interactive = task_info.kind == CommanderTaskKind::Standard
                && !(hook.is_some() && permit == Permission::ReadOnly);
            let mut broker = approvals::Broker {
                commander: self,
                request: stream.request,
                project: &p.id,
                task: &request.task,
                turn: &tid,
                cwd,
                provider,
                read_only: permit == Permission::ReadOnly,
                interactive,
            };
            let input = RunProviderInput {
                provider,
                executable,
                cwd: cwd.into(),
                model: request.model,
                reasoning_effort: request.effort,
                session_id,
                permission_profile: permit,
                workflow_read_only: hook.is_some() && permit == Permission::ReadOnly,
                interactive,
                prompt: pinned.dispatch_text,
                full_access: false,
            };
            let run = slot.monitor(&tid, req, cancel, |signal| {
                let mut record = |event: ProviderEvent| {
                    if let ProviderEvent::Tool { kind, state, .. } = &event {
                        // A command can write files without reporting them, so it counts too.
                        changed |= *state == ActivityState::Completed
                            && (*kind == ActivityKind::File
                                || *kind == ActivityKind::Command
                                    && permit != Permission::ReadOnly);
                        tool_failed |= *state == ActivityState::Failed;
                    }
                    // Provider output proves delivery even when the local commit below fails.
                    match &event {
                        ProviderEvent::TextDelta { .. } => text_seen = true,
                        ProviderEvent::Result { .. } => terminal = true,
                        ProviderEvent::Tool {
                            target: Some(target),
                            ..
                        } => targets.push(target.clone()),
                        _ => {}
                    }
                    if commit_failed
                        || self
                            .write(|db, events| stream.record(db, events, &event))
                            .is_err()
                    {
                        commit_failed = true;
                        return Err("Could not commit provider event.".into());
                    }
                    Ok(())
                };
                providers.run_provider(input, signal, &mut record, &mut broker)
            });
            if let Ok(v) = run {
                if !commit_failed && v.provider == provider && is_provider_run_result(&json!(v)) {
                    result = v;
                }
            }
        }
        let mut outcome = result.outcome;
        let mut evidence = result.evidence;
        terminal |= evidence == Evidence::ProviderResult;
        if outcome == Outcome::Completed && !terminal {
            outcome = Outcome::Uncertain
        }
        if outcome == Outcome::Uncertain && evidence == Evidence::SpawnError {
            outcome = Outcome::Failed
        }
        // Only a provider that received the prompt can ask for permission.
        let asked = exists(
            &self.db(),
            "SELECT 1 FROM approvals WHERE turn_id=?",
            [&tid],
        )?;
        let delivery = if !submitted || evidence == Evidence::SpawnError {
            "not-delivered"
        } else if terminal || text_seen || asked {
            "delivered"
        } else {
            "uncertain"
        };
        let text: String =
            self.db()
                .query_row("SELECT content FROM messages WHERE id=?", [&message], |r| {
                    r.get(0)
                })?;
        let (refused, allowed) = approvals::outcome(&self.db(), &tid)?;
        // A provider can end a blocked turn normally with nothing done and nothing said.
        if outcome == Outcome::Completed
            && text.trim().is_empty()
            && !(changed || allowed)
            && (refused || tool_failed)
        {
            outcome = Outcome::Failed;
            if refused {
                evidence = Evidence::ApprovalRequired
            }
        }
        let artifacts = crate::evidence::collect_turn_artifacts(Path::new(cwd), &text, &targets);
        let turn=self.write(|db,events|{
 let at=now();
 approvals::close(db,events,stream.request,&p.id,&tid,approvals::EXPIRED)?;
 if let Some(session)=result.session_id{stream.session(db,&session)?;}
 db.execute("UPDATE turns SET delivery_state=?,outcome=?,finished_at=? WHERE id=?",params![delivery,outcome.as_str(),at,tid])?;
 if let Some(h)=&handoff{
 let status=if delivery=="not-delivered"{"not-delivered"}else if outcome==Outcome::Uncertain||delivery=="uncertain"{"uncertain"}else{"dispatched"};
 db.execute("UPDATE handoffs SET status=?,evidence_json=? WHERE id=?",params![status,json!({"outcome":outcome,"evidence":evidence}).to_string(),h.id])?;
 }
 if text.is_empty(){db.execute("DELETE FROM messages WHERE id=?",[&message])?;}
 if finish{finish_verdict(db,&tid,&text,outcome)?;}
 for a in artifacts{
 db.execute("INSERT INTO turn_artifacts(id,turn_id,task_id,kind,path_or_url,label,source,created_at) VALUES(?,?,?,?,?,?,?,?)",params![id(),tid,request.task,name(a.kind),a.path_or_url,a.label,name(a.source),at])?;
 }
 if let Some(h)=hook{
 let quota=outcome==Outcome::Failed&&delivery=="delivered"&&evidence==Evidence::ProviderResult&&result.quota_exhausted==Some(true)&&!cancel.load(Ordering::Acquire)&&!stopped(db,&tid)?;
 (h.finished)(db,&tid,outcome,&text,quota)?;
 }
 stream.append(db,events,json!({"type":"turn.finished","outcome":outcome,"evidence":evidence,"exitCode":result.exit_code}))?;
 turn_by_id(db,&tid)
 })?;
        let summary_refresh = if outcome == Outcome::Completed {
            self.refresh_both(&task_info).ok().map(Box::new)
        } else {
            None
        };
        Ok(V::Turn {
            turn: turn.into(),
            task: task_info.into(),
            assistant_text: Some(text),
            handoff,
            summary_refresh,
        })
    }
}
fn finish_verdict(db: &Connection, id: &str, text: &str, outcome: Outcome) -> Result<()> {
    use regex::Regex;
    let verdict = Regex::new(r"(?i)FINISH_VERDICT\s*:\s*(met|not-met|inconclusive)\b")
        .unwrap()
        .captures(text)
        .filter(|_| outcome == Outcome::Completed)
        .map(|m| m[1].to_lowercase())
        .unwrap_or_else(|| "inconclusive".into());
    let evidence = Regex::new(r"(?i)FINISH_EVIDENCE\s*:\s*([^\r\n]+)")
        .unwrap()
        .captures(text)
        .map(|m| m[1].trim().to_owned())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| {
            if outcome == Outcome::Completed {
                "No structured FINISH_EVIDENCE reported by provider.".into()
            } else {
                format!("Turn ended with outcome {}.", outcome.as_str())
            }
        });
    db.execute(
        "UPDATE turns SET finish_verdict=?,finish_evidence=? WHERE id=?",
        params![verdict, trim_limit(&redact(&evidence), 1000), id],
    )?;
    Ok(())
}
