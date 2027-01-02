use super::*;
fn project_row(r: &Row) -> Result<CommanderProject> {
    Ok(CommanderProject {
        pstack_enabled: r.get("pstack_enabled")?,
        github_repo: r.get("github_repo")?,
        id: r.get("id")?,
        root_path: r.get("root_path")?,
        name: r.get("name")?,
        objective: r.get("objective")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}
fn task_row(r: &Row) -> Result<CommanderTask> {
    Ok(CommanderTask {
        archived_at: r.get("archived_at")?,
        unread: r.get("unread")?,
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        title: r.get("title")?,
        objective: r.get("objective")?,
        finish_condition: r.get("finish_condition")?,
        status: enum_col(r, "status")?,
        kind: enum_col(r, "kind")?,
        permission_profile: enum_col(r, "permission_profile")?,
        pinned_instruction: r.get("pinned_instruction")?,
        pinned_path: r.get("pinned_path")?,
        worktree_path: r.get("worktree_path")?,
        worktree_branch: r.get("worktree_branch")?,
        worktree_base: r.get("worktree_base")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        completed_at: r.get("completed_at")?,
    })
}
pub(super) fn project(db: &Connection, p: &str) -> Result<CommanderProject> {
    query(db, "SELECT * FROM projects WHERE id=?", [p], project_row)?
        .pop()
        .ok_or_else(|| fault("PROJECT_NOT_FOUND", "Project was not found."))
}
pub(super) fn task(db: &Connection, t: &str) -> Result<CommanderTask> {
    query(db, "SELECT * FROM tasks WHERE id=?", [t], task_row)?
        .pop()
        .ok_or_else(|| fault("TASK_NOT_FOUND", "Task was not found."))
}
pub(super) fn root<'a>(task: &'a CommanderTask, p: &'a CommanderProject) -> &'a str {
    task.worktree_path.as_deref().unwrap_or(&p.root_path)
}
pub(super) fn scope_project(db: &Connection, scope: &Scope) -> Result<CommanderProject> {
    match scope.kind {
        CommanderSummaryScopeKind::Project => project(db, &scope.id),
        CommanderSummaryScopeKind::Task => project(db, &task(db, &scope.id)?.project_id),
    }
}
fn list(
    db: &Connection,
    p: &str,
    status: Option<CommanderTaskStatus>,
    archived: Option<bool>,
    unread: bool,
) -> Result<Vec<CommanderTask>> {
    project(db, p)?;
    query(db,"SELECT * FROM tasks WHERE project_id=?1 AND deleted_at IS NULL AND NOT EXISTS (
 SELECT 1 FROM workflow_plans p JOIN workflows w ON w.id=p.workflow_id
 WHERE p.task_id=tasks.id AND w.active_task_id!=tasks.id)
 AND (?2 IS NULL OR status=?2) AND (?3 IS NULL OR (archived_at IS NOT NULL)=?3) AND (?4=0 OR unread=1)
 ORDER BY updated_at DESC,id",params![p,status.map(CommanderTaskStatus::as_str),archived,unread],task_row)
}
fn pin(path: Option<String>) -> Result<Option<String>> {
    validate_pinned_path(path.as_deref()).map_err(|e| fault("INVALID_PINNED_PATH", e.to_string()))
}
fn as_task(t: CommanderTask) -> V {
    V::Task {
        task: t.into(),
        messages: None,
        turns: None,
        token_usage: None,
        workflow: None,
    }
}
pub(super) fn create_task(
    db: &Connection,
    events: &mut Vec<CommanderEvent>,
    req: &str,
    cmd: C,
) -> Result<CommanderTask> {
    let C::TasksCreate {
        project_id,
        title,
        objective,
        finish_condition,
        permission_profile,
        pinned_instruction,
        pinned_path,
        kind,
    } = cmd
    else {
        unreachable!()
    };
    project(db, &project_id)?;
    let tid = format!("commander:task:{req}");
    let at = now();
    let permission = permission_profile.unwrap_or(Permission::ReadOnly);
    let kind = kind.unwrap_or(CommanderTaskKind::Standard);
    let objective = objective.unwrap_or_default();
    let finish = finish_condition.unwrap_or_default();
    let instruction = pinned_instruction.unwrap_or_default();
    let path = pin(pinned_path.flatten())?;
    if db.execute("INSERT OR IGNORE INTO tasks(id,project_id,title,objective,finish_condition,kind,permission_profile,pinned_instruction,pinned_path,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",params![tid,project_id,title,objective,finish,kind.as_str(),permission.as_str(),instruction,path,at,at])?==1{
 append(db,events,req,json!({"type":"task.created","taskId":tid,"projectId":project_id}))?;
 }
    let t = task(db, &tid)?;
    if t.project_id != project_id
        || t.title != title
        || t.objective != objective
        || t.finish_condition != finish
        || t.kind != kind
        || t.permission_profile != permission
        || t.pinned_instruction != instruction
        || t.pinned_path != path
    {
        return Err(conflict());
    }
    Ok(t)
}

impl Commander {
    pub(super) fn task_project(&self, task_id: &str) -> Result<(CommanderTask, CommanderProject)> {
        let db = self.db();
        let t = task(&db, task_id)?;
        let p = project(&db, &t.project_id)?;
        Ok((t, p))
    }
    pub(super) fn project_command(&self, req: &str, cmd: C, cancel: &AtomicBool) -> Result<V> {
        match cmd{
 C::ProjectsList=>Ok(V::Projects{projects:query(&self.db(),"SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC,id",[],project_row)?}),
 C::ProjectsGet{project_id:p}=>{
 let db=self.db();Ok(V::ProjectWithTasks{project:project(&db,&p)?,tasks:list(&db,&p,None,None,false)?})
 }
 C::ProjectsCreate{pstack_enabled,root_path,name,objective,github_repo}=>{
 let path=absolute(&root_path)?;
 let name=name.or_else(||path.file_name().and_then(|n|n.to_str()).map(str::to_owned)).filter(|n|!n.is_empty()).unwrap_or_else(||root_path.clone());
 let obj=objective.unwrap_or_default();
 let p=format!("commander:project:{req}");
 self.write(|db,events|{
 let at=now();
 if db.execute("INSERT OR IGNORE INTO projects(id,root_path,name,objective,github_repo,pstack_enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",params![p,root_path,name,obj,github_repo,pstack_enabled,at,at])?==1{
 append(db,events,req,json!({"type":"project.created","projectId":p}))?;
 }
 let project=project(db,&p)?;
 if project.root_path!=root_path||project.name!=name||project.objective!=obj||project.github_repo!=github_repo||project.pstack_enabled!=pstack_enabled{return Err(conflict())}
 Ok(V::Project{project,summary_refresh:None})
 })
 }
 C::ProjectsUpdate{project_id,name,objective,root_path,github_repo,pstack_enabled}=>{
 let old=project(&self.db(),&project_id)?;
 let _lease=self.reserve(&old,&old.root_path,None)?;
 let mut p=project(&self.db(),&project_id)?;
 if let Some(v)=name{p.name=v}
 if let Some(v)=objective{p.objective=v}
 if let Some(v)=root_path{absolute(&v)?;p.root_path=v}
 if let Some(v)=github_repo{p.github_repo=(!v.is_empty()).then_some(v)}
 if let Some(v)=pstack_enabled{p.pstack_enabled=v}
 let fields=changed(&old,&p,&["githubRepo","name","objective","rootPath","pstackEnabled"]);
 if !fields.is_empty(){
 p.updated_at=now();
 self.write(|db,events|{
 db.execute("UPDATE projects SET github_repo=?,name=?,objective=?,root_path=?,pstack_enabled=?,updated_at=? WHERE id=?",params![p.github_repo,p.name,p.objective,p.root_path,p.pstack_enabled,p.updated_at,p.id])?;
 append(db,events,req,json!({"type":"project.updated","projectId":p.id,"changedFields":fields}))
 })?;
 }
 let summary_refresh=(p.name!=old.name||p.objective!=old.objective).then(||self.refresh(Scope::project(&p.id))).transpose()?;
 Ok(V::Project{project:p,summary_refresh})
 }
 C::ProjectsDelete{project_id:p}=>self.write(|db,events|{
 let project=project(db,&p)?;
 if exists(db,"SELECT 1 FROM projects WHERE id=?1 AND owner_pid IS NOT NULL UNION SELECT 1 FROM owner_leases WHERE project_id=?1",[&p])?{return Err(busy())}
 db.execute("UPDATE projects SET deleted_at=?1,updated_at=?1 WHERE id=?2",params![now(),p])?;
 append(db,events,req,json!({"type":"project.updated","projectId":p,"changedFields":["deletedAt"]}))?;
 Ok(V::Project{project,summary_refresh:None})
 }),
 C::ProjectsDoctor{project_id:p}=>{
 let proj=project(&self.db(),&p)?;
 let tasks=query(&self.db(),"SELECT * FROM tasks WHERE project_id=? ORDER BY updated_at DESC,id",[&p],task_row)?;
 Ok(V::Doctor{doctor:block_on(crate::doctor::run_project_doctor(&proj,&tasks,None))})
 }
 C::ProjectsInspect{root_path}=>{
 let root=absolute(&root_path)?;
 Ok(V::ProjectFolder{pstack_repo_ready:crate::doctor::repo_has_pstack_setup(root),empty_folder:crate::github::is_empty_or_missing(root),origin_repo:block_on(crate::github::origin_repo(root))})
 }
 C::ProjectsClone{github_repo,root_path}=>{
 let root=absolute(&root_path)?;
 ensure(crate::github::is_empty_or_missing(root),"FOLDER_NOT_EMPTY","Clone into a new or empty folder.")?;
 github(cancel,|rx|crate::github::clone_github_repository(&github_repo,&self.home,root,None,Some(rx)))?;
 Ok(V::Ok{ok:true,message:format!("Cloned {github_repo}.")})
 }
 C::ProjectsIssues{project_id}=>{
 let p=project(&self.db(),&project_id)?;
 let repo=p.github_repo.ok_or_else(||fault("NO_REPOSITORY","Link a GitHub repository first."))?;
 let root=absolute(&p.root_path)?;
 let issues=github(cancel,|rx|crate::github::list_github_issues(&repo,&self.home,root,Some(rx)))?;
 Ok(V::Issues{issues,github_repo:repo})
 }
 C::ProjectsRepositories=>Ok(V::Repositories{repositories:github(cancel,|rx|crate::github::list_github_repositories(&self.home,Some(rx)))?}),
 C::TasksList{project_id,status,archived,unread_only}=>Ok(V::Tasks{tasks:list(&self.db(),&project_id,status,Some(archived.unwrap_or(false)),unread_only.unwrap_or(false))?}),
 C::TasksCreate{..}=>self.write(|db,events|create_task(db,events,req,cmd).map(as_task)),
 C::TasksDelete{task_id}=>self.write(|db,_|{
 let t=task(db,&task_id)?;
 db.execute("UPDATE tasks SET deleted_at=?1,updated_at=?1 WHERE id=?2",params![now(),t.id])?;
 Ok(as_task(t))
 }),
 C::TasksUpdate{ref task_id,..}|C::TasksArchive{ref task_id,..}=>{
 let (before,p)=self.task_project(task_id)?;
                // Archiving also removes the thread's worktrees, including hidden workflow planners'.
                let stale = match cmd {
                    C::TasksArchive { archived: true, .. } => self.thread_worktrees(&before.id)?,
                    _ => Vec::new(),
                };
                // Read state touches no workspace, so marking it must not block or wait for a turn.
                let read_state = matches!(
                    cmd,
                    C::TasksUpdate {
                        title: None,
                        objective: None,
                        finish_condition: None,
                        status: None,
                        permission_profile: None,
                        pinned_instruction: None,
                        pinned_path: None,
                        ..
                    }
                );
                let _lease = if matches!(cmd, C::TasksUpdate { .. }) && !read_state {
                    Some(self.reserve(&p, root(&before, &p), None)?)
                } else {
                    None
                };
                let force = matches!(
                    cmd,
                    C::TasksArchive {
                        archived: true,
                        force: Some(true),
                        ..
                    }
                );
                let _stale_leases = stale
                    .iter()
                    .map(|t| self.reserve(&p, root(t, &p), None))
                    .collect::<Result<Vec<_>>>()?;
                self.remove_worktrees(&stale, &p, force)?;
 let id=task_id.clone();
 let (t,refresh)=self.write(|db,events|{
 let old=task(db,&id)?;
 let mut t=old.clone();
 if let C::TasksUpdate{title,objective,finish_condition,status,permission_profile,pinned_instruction,pinned_path,unread,..}=cmd{
 if let Some(v)=title{t.title=v}
 if let Some(v)=objective{t.objective=v}
 if let Some(v)=finish_condition{t.finish_condition=v}
 if let Some(v)=status{t.status=v}
 if let Some(v)=permission_profile{t.permission_profile=v}
 if let Some(v)=pinned_instruction{t.pinned_instruction=v}
 if let Some(v)=pinned_path{t.pinned_path=pin(v)?}
 if let Some(v)=unread{t.unread=v}
 }else if let C::TasksArchive{archived,..}=cmd{if t.archived_at.is_some()!=archived{t.archived_at=archived.then(now)}}
 let fields=changed(&old,&t,&["title","objective","finishCondition","status","permissionProfile","pinnedInstruction","pinnedPath","unread","archivedAt"]);
 if !fields.is_empty(){
 if fields!=["unread"]{t.updated_at=now();}
 t.completed_at=(t.status==CommanderTaskStatus::Completed).then(||old.completed_at.unwrap_or_else(now));
 db.execute("UPDATE tasks SET title=?,objective=?,finish_condition=?,status=?,permission_profile=?,pinned_instruction=?,pinned_path=?,unread=?,updated_at=?,completed_at=?,archived_at=? WHERE id=?",params![t.title,t.objective,t.finish_condition,t.status.as_str(),t.permission_profile.as_str(),t.pinned_instruction,t.pinned_path,t.unread,t.updated_at,t.completed_at,t.archived_at,t.id])?;
 append(db,events,req,json!({"type":"task.updated","projectId":t.project_id,"taskId":t.id,"status":t.status,"changedFields":fields}))?;
 }
 let refresh=t.title!=old.title||t.objective!=old.objective||t.status!=old.status;
 Ok((t,refresh))
 })?;
 if !refresh{return Ok(as_task(t))}
 let summary=self.refresh_both(&t)?;
 Ok(V::TaskWithSummaryRefresh{task:t.into(),summary_refresh:CommanderTaskSummaryRefresh{task:Some(summary.task),project:Some(summary.project)}})
 }
 C::TasksWorktreeCreate{ref task_id,..}|C::TasksWorktreeStatus{ref task_id}|C::TasksWorktreeRemove{ref task_id,..}=>{
 let (t,p)=self.task_project(task_id)?;
 let project_root=absolute(&p.root_path)?;
 let path=t.worktree_path.as_deref();let branch=t.worktree_branch.as_deref();let base=t.worktree_base.as_deref();
 let mut removed=None;let mut dry_run=None;let mut message=None;
 let worktree=match &cmd {
 C::TasksWorktreeCreate{base_branch,..}=>{
 let status=block_on(create_task_worktree(CreateWorktreeInput{commander_home:&self.home,project_id:&p.id,task_id:&t.id,project_root,existing_path:path,existing_branch:branch,existing_base:base,base_branch:base_branch.as_deref()})).map_err(worktree_error)?;
 self.db().execute("UPDATE tasks SET worktree_path=?,worktree_branch=?,worktree_base=?,updated_at=? WHERE id=?",params![status.worktree_path,status.branch,status.base_branch,now(),t.id])?;
 status
 }
 C::TasksWorktreeRemove{dry_run:dry,..}=>{
 let _lease=self.reserve(&p,root(&t,&p),None)?;
 let _guard=crate::sandbox::guard_removal(&self.home,&t).map_err(|e|fault("SANDBOX_ACTIVE",e))?;
 let res=block_on(remove_task_worktree(RemoveWorktreeInput{commander_home:&self.home,task_id:&t.id,project_root,worktree_path:path,worktree_branch:branch,worktree_base:base,dry_run:dry.unwrap_or(false),force:false})).map_err(worktree_error)?;
 if res.removed&&!res.dry_run{
 self.db().execute("UPDATE tasks SET worktree_path=NULL,worktree_branch=NULL,worktree_base=NULL,updated_at=? WHERE id=?",params![now(),t.id])?;
 }
 removed=Some(res.removed);dry_run=Some(res.dry_run);message=Some(res.message);
 res.status
 }
 _=>block_on(inspect_task_worktree(InspectWorktreeInput{task_id:&t.id,project_root,worktree_path:path,worktree_branch:branch,worktree_base:base})),
 };
 Ok(V::Worktree{task:task(&self.db(),task_id)?.into(),worktree,removed,dry_run,message})
 }
 _=>unreachable!()
 }
    }
}
impl Commander {
    /// The thread's own worktree and those of its workflow's planner threads.
    fn thread_worktrees(&self, task_id: &str) -> Result<Vec<CommanderTask>> {
        query(
            &self.db(),
            "SELECT * FROM tasks WHERE worktree_path IS NOT NULL AND (id=?1 OR id IN (
             SELECT p.task_id FROM workflow_plans p JOIN workflows w ON w.id=p.workflow_id
             WHERE w.active_task_id=?1))",
            params![task_id],
            task_row,
        )
    }
    /// Removes nothing if any worktree is dirty unless forced. A branch is deleted only if git considers it merged.
    fn remove_worktrees(
        &self,
        tasks: &[CommanderTask],
        p: &CommanderProject,
        force: bool,
    ) -> Result<()> {
        let _guards = tasks
            .iter()
            .map(|task| {
                crate::sandbox::guard_removal(&self.home, task)
                    .map_err(|e| fault("SANDBOX_ACTIVE", e))
            })
            .collect::<Result<Vec<_>>>()?;
        if !force {
            for path in tasks.iter().filter_map(|t| t.worktree_path.as_deref()) {
                if block_on(crate::worktree::is_worktree_dirty(path.as_ref())) {
                    return Err(fault(
                        "WORKTREE_DIRTY",
                        format!("Commit, stash, or discard the changes in the dirty worktree at {path} first."),
                    ));
                }
            }
        }
        for t in tasks {
            let project_root = absolute(&p.root_path)?;
            block_on(remove_task_worktree(RemoveWorktreeInput {
                commander_home: &self.home,
                task_id: &t.id,
                project_root,
                worktree_path: t.worktree_path.as_deref(),
                worktree_branch: t.worktree_branch.as_deref(),
                worktree_base: t.worktree_base.as_deref(),
                dry_run: false,
                force,
            }))
            .map_err(worktree_error)?;
            self.db().execute(
                "UPDATE tasks SET worktree_path=NULL,worktree_branch=NULL,worktree_base=NULL WHERE id=?",
                params![t.id],
            )?;
            if let Some(branch) = t.worktree_branch.as_deref() {
                let args = ["branch", "-d", "--", branch].map(str::to_owned);
                // An unmerged branch holds the thread's commits, so a refusal here is fine.
                block_on(crate::worktree::run_git(project_root, &args, 15_000, None));
            }
        }
        Ok(())
    }
}
fn changed<'a, T: serde::Serialize>(old: &T, new: &T, keys: &[&'a str]) -> Vec<&'a str> {
    let old = json!(old);
    let new = json!(new);
    keys.iter().copied().filter(|k| old[k] != new[k]).collect()
}
fn worktree_error(e: WorktreeError) -> Fault {
    let msg = e.to_string();
    fault(
        if msg.contains("dirty") {
            "WORKTREE_DIRTY"
        } else {
            "WORKTREE_FAILED"
        },
        msg,
    )
}
fn github<
    T,
    F: std::future::Future<Output = std::result::Result<T, crate::github::GitHubError>>,
>(
    cancel: &AtomicBool,
    f: impl FnOnce(tokio::sync::watch::Receiver<bool>) -> F,
) -> Result<T> {
    let (tx, rx) = tokio::sync::watch::channel(false);
    block_on(async {
        let job = f(rx);
        tokio::pin!(job);
        loop {
            tokio::select! {
            result=&mut job=>return result.map_err(|_|fault("GITHUB_UNAVAILABLE","Check the repository, network and GitHub CLI sign-in (gh auth login).")),
            _=tokio::time::sleep(Duration::from_millis(100))=>{if cancel.load(Ordering::Acquire){let _=tx.send(true);}}
            }
        }
    })
}
