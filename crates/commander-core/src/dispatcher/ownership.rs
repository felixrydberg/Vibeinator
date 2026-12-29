use super::*;

pub(super) struct Lease {
    token: String,
    slots: HashMap<Option<String>, bool>,
}

pub(super) struct TurnSlot<'a> {
    owner: &'a Commander,
    key: (String, String),
    task: Option<String>,
    pub token: String,
}

impl Drop for TurnSlot<'_> {
    fn drop(&mut self) {
        let mut roots = self.owner.leases.lock().expect("root reservations");
        let Some(lease) = roots.get_mut(&self.key) else {
            return;
        };
        lease.slots.remove(&self.task);
        if !lease.slots.is_empty() {
            return;
        }
        roots.remove(&self.key);
        let (p, r) = &self.key;
        let _ = transaction(&self.owner.db(), |db| -> Result<()> {
            db.execute("DELETE FROM owner_leases WHERE project_id=? AND execution_root=? AND owner_token=?",params![p,r,self.token])?;
            db.execute("UPDATE projects SET owner_pid=NULL,owner_token=NULL,owner_started_at=NULL,owner_heartbeat_at=NULL,stop_requested_at=NULL WHERE id=? AND owner_token=?",params![p,self.token])?;
            Ok(())
        });
    }
}
fn dead(pid: i64) -> bool {
    u32::try_from(pid).is_ok_and(|pid| pid > 0 && inspect_process(pid) == ProcessPresence::Dead)
}

fn owner_pid(db: &Connection, p: &str, r: &str) -> Result<Option<i64>> {
    Ok(db.query_row("SELECT COALESCE((SELECT owner_pid FROM owner_leases WHERE project_id=?1 AND execution_root=?2),(SELECT owner_pid FROM projects WHERE id=?1 AND root_path=?2))",params![p,r],|row|row.get(0))?)
}

fn recover(db: &Connection, events: &mut Vec<CommanderEvent>, p: &str, r: &str) -> Result<()> {
    let req = format!("recovery:{}", id());
    let unfinished=query(db,"SELECT turns.id,task_id,delivery_state,metadata_json FROM turns JOIN tasks ON tasks.id=turns.task_id JOIN projects ON projects.id=tasks.project_id
 WHERE tasks.project_id=? AND COALESCE(turns.execution_root,projects.root_path)=? AND outcome IS NULL
 AND NOT EXISTS(SELECT 1 FROM reconciliation WHERE turn_id=turns.id) ORDER BY task_id,ordinal",params![p,r],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,json_col::<Value>(row,"metadata_json")?)))?;
    for (turn, task, state, metadata) in unfinished {
        if metadata["imported"] == true || metadata["historicalOnly"] == true {
            continue;
        }
        let (delivery, outcome) = if state == "not-started" {
            ("not-delivered", "cancelled")
        } else {
            ("uncertain", "uncertain")
        };
        db.execute("UPDATE turns SET delivery_state=?,outcome=?,finished_at=? WHERE id=? AND outcome IS NULL",params![delivery,outcome,now(),turn])?;
        approvals::close(db, events, &req, p, &turn, approvals::EXPIRED)?;
        append(
            db,
            events,
            &req,
            json!({"type":"turn.recovered","projectId":p,"taskId":task,"turnId":turn,"deliveryState":delivery}),
        )?;
    }
    db.execute(
        "DELETE FROM owner_leases WHERE project_id=? AND execution_root=?",
        params![p, r],
    )?;
    db.execute("UPDATE projects SET owner_pid=NULL,owner_token=NULL,owner_started_at=NULL,owner_heartbeat_at=NULL,stop_requested_at=NULL WHERE id=? AND root_path=?",params![p,r])?;
    Ok(())
}
pub(super) fn recover_if_dead(
    db: &Connection,
    events: &mut Vec<CommanderEvent>,
    p: &str,
    r: &str,
) -> Result<()> {
    if owner_pid(db, p, r)?.is_some_and(dead) {
        recover(db, events, p, r)?;
    }
    Ok(())
}
pub(super) fn recover_dead_owners_on_open(
    db: &Connection,
    events: &mut Vec<CommanderEvent>,
) -> Result<()> {
    let roots=query(db,"SELECT project_id,execution_root FROM owner_leases UNION SELECT id,root_path FROM projects WHERE owner_pid IS NOT NULL",[],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?;
    for (p, r) in roots {
        recover_if_dead(db, events, &p, &r)?;
    }
    for pid in query(db,"SELECT DISTINCT planner_pid FROM workflow_plans WHERE turn_id IS NULL AND error IS NULL AND planner_pid IS NOT NULL",[],|row|Ok(row.get::<_,i64>(0)?))?{
 if dead(pid){db.execute("UPDATE workflow_plans SET error='interrupted' WHERE planner_pid=? AND turn_id IS NULL AND error IS NULL",[pid])?;}
 }
    Ok(())
}

pub(super) fn stopped(db: &Connection, turn: &str) -> Result<bool> {
    exists(
        db,
        "SELECT 1 FROM events WHERE turn_id=? AND kind='turn.stop-requested'",
        [turn],
    )
}

impl TurnSlot<'_> {
    pub fn check(&self, db: &Connection) -> Result<()> {
        let (p, r) = &self.key;
        if exists(
            db,
            "SELECT 1 FROM owner_leases WHERE project_id=? AND execution_root=? AND owner_token=?",
            params![p, r, self.token],
        )? {
            Ok(())
        } else {
            Err(busy())
        }
    }
    pub fn monitor<T>(
        &self,
        turn: &str,
        req: &str,
        cancel: &AtomicBool,
        run: impl FnOnce(&AtomicBool) -> T,
    ) -> T {
        let signal = AtomicBool::new(false);
        let (done, wait) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            let signal = &signal;
            scope.spawn(move || {
                let mut heartbeat = std::time::Instant::now();
                loop {
                    if cancel.load(Ordering::Acquire) {
                        let _ = self.owner.stop(req, turn);
                        signal.store(true, Ordering::Release);
                        return;
                    }
                    let mut poll = || -> Result<bool> {
                        let db = self.owner.db();
                        self.check(&db)?;
                        if heartbeat.elapsed() >= Duration::from_secs(1) {
                            let at = now();
                            db.execute(
                                "UPDATE owner_leases SET owner_heartbeat_at=? WHERE owner_token=?",
                                params![at, self.token],
                            )?;
                            db.execute(
                                "UPDATE projects SET owner_heartbeat_at=? WHERE owner_token=?",
                                params![at, self.token],
                            )?;
                            heartbeat = std::time::Instant::now();
                        }
                        stopped(&db, turn)
                    };
                    if poll().unwrap_or(true) {
                        signal.store(true, Ordering::Release);
                        return;
                    }
                    if !matches!(
                        wait.recv_timeout(Duration::from_millis(100)),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    ) {
                        return;
                    }
                }
            });
            let value = run(signal);
            drop(done);
            value
        })
    }
}

impl Commander {
    pub(super) fn reserve(
        &self,
        project: &CommanderProject,
        root: &str,
        chat: Option<&CommanderTask>,
    ) -> Result<TurnSlot<'_>> {
        let key = (project.id.clone(), root.to_string());
        let task = chat.map(|t| t.id.clone());
        let writer = chat.is_some_and(|t| t.permission_profile == Permission::WorkspaceWrite);
        let mut roots = self.leases.lock().expect("root reservations");
        let mut events = vec![];
        let lease = if let Some(existing) = roots.get_mut(&key) {
            if task.is_none()
                || existing.slots.contains_key(&None)
                || existing.slots.contains_key(&task)
                || writer && existing.slots.values().any(|w| *w)
            {
                return Err(busy());
            }
            if !exists(&self.db(),"SELECT 1 FROM owner_leases WHERE project_id=? AND execution_root=? AND owner_token=?",params![project.id,root,existing.token])?{return Err(busy())}
            existing
        } else {
            let token = id();
            transaction(&self.db(), |db| -> Result<()> {
                let p = &project.id;
                if let Some(pid) = owner_pid(db, p, root)? {
                    if !dead(pid) {
                        return Err(busy());
                    }
                    recover(db, &mut events, p, root)?;
                }
                let at = now();
                let pid = std::process::id();
                db.execute("INSERT INTO owner_leases(project_id,execution_root,owner_pid,owner_token,owner_started_at,owner_heartbeat_at) VALUES(?,?,?,?,?,?)",params![p,root,pid,token,at,at])?;
                db.execute("UPDATE projects SET owner_pid=?,owner_token=?,owner_started_at=?,owner_heartbeat_at=?,stop_requested_at=NULL WHERE id=? AND root_path=?",params![pid,token,at,at,p,root])?;
                Ok(())
            })?;
            roots.entry(key.clone()).or_insert(Lease {
                token,
                slots: HashMap::new(),
            })
        };
        lease.slots.insert(task.clone(), writer);
        let slot = TurnSlot {
            owner: self,
            key,
            task,
            token: lease.token.clone(),
        };
        drop(roots);
        for event in events {
            (self.publish)(event);
        }
        Ok(slot)
    }

    pub(super) fn stop(&self, req: &str, turn_id: &str) -> Result<V> {
        self.write(|db,events|{
 let turn=turn_by_id(db,turn_id)?;
 let t=task(db,&turn.task_id)?;
 let p=project(db,&t.project_id)?;
 let root=turn.execution_root.as_deref().unwrap_or(&p.root_path);
 let active=turn.outcome.is_none() && owner_pid(db,&p.id,root)?.is_some() && exists(db,"SELECT 1 FROM turns WHERE id=? AND delivery_state IN ('not-started','submitting','delivered')
 AND NOT EXISTS(SELECT 1 FROM events WHERE turn_id=turns.id AND kind IN ('turn.finished','turn.reconciled')) AND NOT EXISTS(SELECT 1 FROM turns later WHERE later.task_id=turns.task_id AND later.ordinal>turns.ordinal)",[turn_id])?;
 if active{
 if exists(db,"SELECT 1 FROM events WHERE kind='turn.stop-requested' AND request_id=? AND turn_id!=?",params![req,turn_id])?{return Err(conflict())}
 if !stopped(db,turn_id)?{
 let at=now();
 db.execute("UPDATE owner_leases SET stop_requested_at=? WHERE project_id=? AND execution_root=?",params![at,p.id,root])?;
 db.execute("UPDATE projects SET stop_requested_at=? WHERE id=? AND root_path=?",params![at,p.id,root])?;
 append(db,events,req,json!({"type":"turn.stop-requested","projectId":p.id,"taskId":t.id,"turnId":turn_id}))?;
 approvals::close(db,events,req,&p.id,turn_id,approvals::STOPPED)?;
 }
 }
 Ok(V::TurnStop{turn:turn.into(),stop_requested:active})
 })
    }

    pub(super) fn reconcile(
        &self,
        req: &str,
        tid: &str,
        resolution: CommanderReconciliationResolution,
        evidence: &str,
    ) -> Result<V> {
        let turn = turn_by_id(&self.db(), tid)?;
        let (t, p) = self.task_project(&turn.task_id)?;
        let _lease = self.reserve(
            &p,
            turn.execution_root
                .as_deref()
                .unwrap_or_else(|| root(&t, &p)),
            None,
        )?;
        self.write(|db,events|{
 let turn=turn_by_id(db,tid)?;
 let saved=json!({"userEvidence":evidence});
 let value=name(resolution);
 let mut info=json!({"resolution":resolution,"evidence":saved});
 if let Some((existing,data))=db.query_row("SELECT resolution,evidence_json FROM reconciliation WHERE turn_id=?",[tid],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).optional()?{
 ensure(existing==value&&serde_json::from_str::<Value>(&data)?==saved,"ALREADY_RECONCILED","This turn has already been reconciled.")?;
 }else{
 ensure(turn.outcome==Some(ProviderRunOutcome::Uncertain)||turn.delivery_state==CommanderDeliveryState::Uncertain||turn.outcome.is_none()&&turn.delivery_state!=CommanderDeliveryState::NotStarted,"RECONCILIATION_NOT_NEEDED","Only an uncertain turn can be reconciled.")?;
 let at=now();
 let (state,outcome)=match value.as_str(){"not-delivered"=>("not-delivered",Some("cancelled")),"delivered"=>("delivered",None),other=>("delivered",Some(other))};
 db.execute("UPDATE turns SET delivery_state=?,outcome=?,finished_at=? WHERE id=?",params![state,outcome,outcome.map(|_|&at),tid])?;
 db.execute("INSERT INTO reconciliation(turn_id,resolution,evidence_json,resolved_at,resolved_by) VALUES(?,?,?,?,'user-command')",params![tid,value,saved.to_string(),at])?;
 append(db,events,req,json!({"type":"turn.reconciled","projectId":p.id,"taskId":t.id,"turnId":tid,"resolution":resolution}))?;
 info["resolvedAt"]=json!(at);
 }
 Ok(V::TurnReconcile{turn:turn_by_id(db,tid)?.into(),reconciliation:info})
 })
    }
}
