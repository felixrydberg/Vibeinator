//! Permission requests. SQLite holds the only copy of a decision, so every client answers the
//! same row and a request that outlives its owner can only expire.
use super::*;
use crate::providers::{ApprovalRequest, Approvals};
use CommanderApprovalAnswer as Answer;
use CommanderApprovalDecider as Decider;
use CommanderApprovalKind as Kind;
use CommanderApprovalState as State;

/// Longer commands are declined, because nobody can review them on a card.
const MAX_TARGET: usize = 32_000;

fn row(r: &Row) -> Result<CommanderApproval> {
    Ok(CommanderApproval {
        id: r.get("id")?,
        task_id: r.get("task_id")?,
        turn_id: r.get("turn_id")?,
        provider: enum_col(r, "provider")?,
        kind: enum_col(r, "kind")?,
        target: r.get("target")?,
        reason: r.get("reason")?,
        outside_sandbox: r.get("outside_sandbox")?,
        can_allow_thread: r.get("can_allow_thread")?,
        state: enum_col(r, "state")?,
        answer: enum_col(r, "answer")?,
        decided_by: enum_col(r, "decided_by")?,
        requested_at: r.get("requested_at")?,
        answered_at: r.get("answered_at")?,
    })
}
fn by_id(db: &Connection, id: &str) -> Result<CommanderApproval> {
    query(db, "SELECT * FROM approvals WHERE id=?", [id], row)?
        .pop()
        .ok_or_else(|| fault("APPROVAL_NOT_FOUND", "Permission request was not found."))
}
fn event(a: &CommanderApproval, project: &str) -> Value {
    let (state, label) = match a.state {
        State::Pending => (ApprovalState::Required, "Needs approval"),
        State::Allowed => (ApprovalState::Allowed, "Allowed"),
        State::Declined => (ApprovalState::Denied, "Declined"),
        State::Expired => (ApprovalState::Expired, "Expired"),
    };
    json!({"type":"turn.approval","projectId":project,"taskId":a.task_id,"turnId":a.turn_id,"state":state,
        "message":format!("{label}: {}",trim_limit(&a.target,1000)),"tool":null,"approval":a})
}

/// Closes a turn's unanswered requests without a user decision.
pub(super) fn close(
    db: &Connection,
    events: &mut Vec<CommanderEvent>,
    req: &str,
    project: &str,
    turn: &str,
    (state, by): (State, Decider),
) -> Result<()> {
    let open = query(
        db,
        "SELECT id FROM approvals WHERE turn_id=? AND state='pending' ORDER BY rowid",
        [turn],
        |r| Ok(r.get::<_, String>(0)?),
    )?;
    for id in open {
        db.execute(
            "UPDATE approvals SET state=?,decided_by=?,answered_at=? WHERE id=?",
            params![name(state), name(by), now(), id],
        )?;
        append(db, events, req, event(&by_id(db, &id)?, project))?;
    }
    Ok(())
}
pub(super) const STOPPED: (State, Decider) = (State::Declined, Decider::Stop);
pub(super) const EXPIRED: (State, Decider) = (State::Expired, Decider::Commander);

/// Whether a turn had an action refused, and whether one that can change something was allowed.
pub(super) fn outcome(db: &Connection, turn: &str) -> Result<(bool, bool)> {
    let any = |filter: &str| {
        exists(
            db,
            &format!("SELECT 1 FROM approvals WHERE turn_id=? AND {filter}"),
            [turn],
        )
    };
    Ok((
        any("state='declined'")?,
        any("state='allowed' AND kind!='file-read'")?,
    ))
}

fn inside(folder: &Path, cwd: &str, target: &str) -> bool {
    // Resolving links and `..` first keeps the read inside the folder it names.
    matches!(
        (Path::new(cwd).join(target).canonicalize(), folder.canonicalize()),
        (Ok(path), Ok(ref folder)) if path.starts_with(folder)
    )
}

pub(super) fn is_pstack_settings(home: &Path, cwd: &str, target: &str) -> bool {
    inside(&home.join(PSTACK_SETTINGS), cwd, target)
}

pub(super) fn in_skill_folder(home: &Path, cwd: &str, target: &str) -> bool {
    SKILL_FOLDERS
        .iter()
        .any(|f| inside(&home.join(f), cwd, target))
}

/// What to tell the provider. After Stop it hears nothing: a decline would let it carry on
/// and finish the turn before the cancellation reaches it.
fn reply(state: State, by: Option<Decider>) -> Option<bool> {
    by.filter(|by| *by != Decider::Stop)
        .map(|_| state == State::Allowed)
}

pub(super) struct Broker<'a> {
    pub commander: &'a Commander,
    pub request: &'a str,
    pub project: &'a str,
    pub task: &'a str,
    pub turn: &'a str,
    pub cwd: &'a str,
    pub provider: ProviderId,
    pub read_only: bool,
    pub interactive: bool,
}
impl Broker<'_> {
    fn decide(
        &self,
        db: &Connection,
        ask: &ApprovalRequest,
        rule: bool,
    ) -> Result<(State, Option<Decider>)> {
        let target = &ask.target;
        // Stop may have been saved before the provider noticed it.
        Ok(if stopped(db, self.turn)? {
            (State::Declined, Some(Decider::Stop))
        } else if self.read_only && ask.kind != Kind::FileRead {
            (State::Declined, Some(Decider::ReadOnly))
        } else if ask.kind == Kind::FileRead
            && (in_skill_folder(&resolve_user_home(None), self.cwd, target)
                // pstack playbooks read it, and a hidden turn cannot ask.
                || !self.interactive
                    && is_pstack_settings(&resolve_user_home(None), self.cwd, target))
        {
            (State::Allowed, Some(Decider::SkillFolder))
        } else if !self.interactive || target.encode_utf16().count() > MAX_TARGET {
            (State::Declined, Some(Decider::Commander))
        } else if rule
            // A rule given inside the sandbox does not cover the same command outside it,
            // and one given in a task sandbox (VM) covers only that VM.
            && exists(
                db,
                "SELECT 1 FROM approvals a JOIN turns given ON given.id=a.turn_id JOIN turns asking ON asking.id=?6 WHERE a.task_id=?1 AND a.provider=?2 AND a.kind=?3 AND a.target=?4 AND a.state='allowed' AND a.answer='allow-thread' AND a.outside_sandbox>=?5 AND json_extract(given.metadata_json,'$.sandboxId') IS json_extract(asking.metadata_json,'$.sandboxId')",
                params![self.task, self.provider.as_str(), name(ask.kind), target, ask.outside_sandbox, self.turn],
            )?
        {
            (State::Allowed, Some(Decider::ThreadRule))
        } else {
            (State::Pending, None)
        })
    }
    fn open(&self, ask: &ApprovalRequest) -> Result<(String, Option<bool>)> {
        let target = redact(&ask.target);
        // A rule must match exactly, so text with a removed credential cannot carry one.
        let rule = ask.kind != Kind::Other && target == ask.target;
        // A hidden turn may read its own project, as providers mostly do without asking.
        // That is the one allow that is not saved as a request.
        if !self.interactive
            && ask.kind == Kind::FileRead
            && inside(Path::new(self.cwd), self.cwd, &ask.target)
            && !stopped(&self.commander.db(), self.turn)?
        {
            return Ok((String::new(), Some(true)));
        }
        self.commander.write(|db, events| {
            let (state, by) = self.decide(db, ask, rule)?;
            let id = id();
            let at = now();
            db.execute("INSERT INTO approvals(id,turn_id,task_id,provider,kind,target,reason,outside_sandbox,can_allow_thread,state,decided_by,requested_at,answered_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                params![id,self.turn,self.task,self.provider.as_str(),name(ask.kind),trim_limit(&target,MAX_TARGET),ask.reason.as_deref().map(redact),ask.outside_sandbox,rule,name(state),by.map(name),at,by.map(|_|&at)])?;
            append(db, events, self.request, event(&by_id(db, &id)?, self.project))?;
            Ok((id, reply(state, by)))
        })
    }
    fn closed(&self, id: &str) -> Result<Option<bool>> {
        let approval = by_id(&self.commander.db(), id)?;
        if approval.state == State::Pending {
            return Ok(None);
        }
        // The turn's own client follows this request ID, wherever the answer came from.
        // Stop publishes its own event.
        if approval.decided_by == Some(Decider::User) {
            self.commander.write(|db, events| {
                append(db, events, self.request, event(&approval, self.project))
            })?;
        }
        Ok(reply(approval.state, approval.decided_by))
    }
}
impl Approvals for Broker<'_> {
    fn request(
        &mut self,
        ask: ApprovalRequest,
    ) -> std::result::Result<(String, Option<bool>), String> {
        self.open(&ask).map_err(|_| {
            "The permission request could not be saved. Reconcile this turn before retrying.".into()
        })
    }
    fn answer(&mut self, id: &str) -> std::result::Result<Option<bool>, String> {
        let answer = self.closed(id).map_err(|_| {
            "The permission answer could not be read. Reconcile this turn before retrying."
                .to_string()
        })?;
        if answer.is_none() && self.commander.closing.load(Ordering::Acquire) {
            return Err("Commander closed while this turn waited for an answer. Reconcile this turn before retrying.".into());
        }
        Ok(answer)
    }
    fn withdraw(&mut self, id: &str) -> std::result::Result<(), String> {
        self.commander
            .write(|db, events| {
                if db.execute("UPDATE approvals SET state='expired',decided_by='commander',answered_at=? WHERE id=? AND state='pending'",params![now(),id])?==1 {
                    append(db, events, self.request, event(&by_id(db, id)?, self.project))?;
                }
                Ok(())
            })
            .map_err(|_| "The permission request could not be closed. Reconcile this turn before retrying.".into())
    }
}

impl Commander {
    /// Ends every turn that waits for an answer. The server calls this before it drains.
    pub fn close_approvals(&self) {
        self.closing.store(true, Ordering::Release);
    }
    pub(super) fn approvals(&self, task_id: Option<&str>) -> Result<V> {
        let db = self.db();
        if let Some(t) = task_id {
            task(&db, t)?;
        }
        Ok(V::Approvals {
            approvals: query(
                &db,
                "SELECT * FROM approvals WHERE task_id=?1 OR (?1 IS NULL AND state='pending') ORDER BY rowid",
                [task_id],
                row,
            )?,
        })
    }
    pub(super) fn answer_approval(&self, req: &str, id: &str, answer: Answer) -> Result<V> {
        // A dead owner cannot deliver an answer, so its requests expire before anyone can allow one.
        self.write(|db, events| {
            let turn = turn_by_id(db, &by_id(db, id)?.turn_id)?;
            let p = project(db, &task(db, &turn.task_id)?.project_id)?;
            recover_if_dead(
                db,
                events,
                &p.id,
                turn.execution_root.as_deref().unwrap_or(&p.root_path),
            )
        })?;
        self.write(|db, _| {
            let approval = by_id(db, id)?;
            ensure(
                answer != Answer::AllowThread || approval.can_allow_thread,
                "THREAD_RULE_UNAVAILABLE",
                "This request cannot be allowed for the whole thread.",
            )?;
            let state = if answer == Answer::Decline {
                State::Declined
            } else {
                State::Allowed
            };
            let first = db.execute("UPDATE approvals SET state=?,answer=?,decided_by='user',answer_request_id=?,answered_at=? WHERE id=? AND state='pending'",params![name(state),name(answer),req,now(),id])?==1;
            let retry = || {
                exists(
                    db,
                    "SELECT 1 FROM approvals WHERE id=? AND answer_request_id=? AND answer=?",
                    params![id, req, name(answer)],
                )
            };
            ensure(
                first || retry()?,
                "APPROVAL_CLOSED",
                format!("This request is already {}.", name(approval.state)),
            )?;
            Ok(V::Approval {
                approval: by_id(db, id)?.into(),
            })
        })
    }
}
