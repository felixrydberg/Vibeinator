import { dispatch } from "./types.ts";
import * as React from "react";
import type {
  CommanderDecisionRow,
  CommanderPermissionProfile,
  CommanderSummary,
  CommanderTurnArtifact,
} from "../../../packages/contracts/src/commander.ts";
import type { Workspace } from "./types.ts";
import { Button, Input, Modal, Textarea, Select } from "./components/ui/controls.tsx";
import { Panel } from "./Panel.tsx";

export function Details({ app }: { app: Workspace }) {
  const task = app.current?.task;
  const [open, setOpen] = React.useState(false);
  const [pinOpen, setPinOpen] = React.useState(false);
  const [profile, setProfile] = React.useState<CommanderPermissionProfile>(
    task?.permissionProfile ?? "read-only",
  );
  const [pin, setPin] = React.useState(task?.pinnedInstruction ?? "");
  const [path, setPath] = React.useState(task?.pinnedPath ?? "");
  const [finish, setFinish] = React.useState(task?.finishCondition ?? "");
  const [projectSummary, setProjectSummary] = React.useState<CommanderSummary | null>(null);
  const [taskSummary, setTaskSummary] = React.useState<CommanderSummary | null>(null);
  const [artifacts, setArtifacts] = React.useState<readonly CommanderTurnArtifact[]>([]);
  const [decisions, setDecisions] = React.useState<readonly CommanderDecisionRow[]>([]);
  React.useEffect(() => {
    if (!task) return;
    setProfile(task.permissionProfile);
    setPin(task.pinnedInstruction);
    setPath(task.pinnedPath ?? "");
    setFinish(task.finishCondition);
  }, [task]);
  async function load() {
    if (!task || !app.project) return;
    const [project, thread, evidence, log] = await Promise.all([
      dispatch({ type: "summaries.get", scope: { kind: "project", id: app.project.id } }),
      dispatch({ type: "summaries.get", scope: { kind: "task", id: task.id } }),
      dispatch({ type: "artifacts.list", taskId: task.id }),
      dispatch({ type: "decisions.get", taskId: task.id }),
    ]);
    if ("summary" in project && typeof project.summary === "object" && project.summary !== null)
      setProjectSummary(project.summary);
    if ("summary" in thread && typeof thread.summary === "object" && thread.summary !== null)
      setTaskSummary(thread.summary);
    if ("artifacts" in evidence) setArtifacts(evidence.artifacts);
    if ("decisions" in log) setDecisions(log.decisions);
  }
  if (!task) return null;
  async function update(data: Parameters<Workspace["run"]>[0]) {
    try {
      await app.run(data);
      return true;
    } catch {
      setProfile(task!.permissionProfile);
      return false;
    }
  }
  async function savePin() {
    const saved = await update({
      type: "tasks.update",
      taskId: task!.id,
      pinnedInstruction: pin.trim(),
      pinnedPath: path.trim() || null,
      finishCondition: finish.trim(),
    });
    if (saved) setPinOpen(false);
  }
  async function refreshSummary(kind: "project" | "task") {
    if (!app.project) return;
    await app.run({
      type: "summaries.refresh",
      scope: kind === "project" ? { kind, id: app.project.id } : { kind, id: task!.id },
    });
    await load();
  }
  return (
    <>
      <Button
        id="thread-details-button"
        size="sm"
        variant="outline"
        onClick={() => {
          setOpen(true);
          void load().catch((e) => app.notify(String(e)));
        }}
      >
        Details
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Thread details" id="thread-details">
        <div className="grid gap-4 text-xs [overflow-wrap:anywhere]">
          {app.error && (
            <p role="alert" className="text-destructive">
              {app.error}
            </p>
          )}
          {task.worktreePath && (
            <p>
              Worktree · {task.worktreeBranch} · {task.worktreePath}
            </p>
          )}
          <label className="grid gap-1">
            Permission profile
            <Select
              id="task-profile-select"
              className="border border-border bg-background rounded px-2 py-1"
              value={profile}
              disabled={
                app.busy ||
                app.current?.workflow?.phase === "compare" ||
                app.current?.workflow?.phase === "planning"
              }
              onChange={(e) => {
                const next = e.target.value as CommanderPermissionProfile;
                setProfile(next);
                void update({ type: "tasks.update", taskId: task.id, permissionProfile: next });
              }}
            >
              {["read-only", "auto", "workspace-write"].map((item) => (
                <option key={item}>{item}</option>
              ))}
            </Select>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setPinOpen(true)}>
              Edit pin and finish
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void update(
                  task.worktreePath
                    ? { type: "tasks.worktree.remove", taskId: task.id }
                    : { type: "tasks.worktree.create", taskId: task.id },
                )
              }
            >
              {task.worktreePath ? "Remove worktree" : "Create worktree"}
            </Button>
            <Panel app={app} />
          </div>
          <section className="grid gap-2">
            <h3 className="font-medium">Summaries</h3>
            <div className="flex gap-2">
              <Button
                size="xs"
                onClick={() => void refreshSummary("project").catch((e) => app.notify(String(e)))}
              >
                Refresh project
              </Button>
              <Button
                size="xs"
                onClick={() => void refreshSummary("task").catch((e) => app.notify(String(e)))}
              >
                Refresh thread
              </Button>
            </div>
            <p className="text-muted-foreground">
              Project: {projectSummary?.content || "No project summary yet."}
            </p>
            <p className="text-muted-foreground">
              Thread: {taskSummary?.content || "No thread summary yet."}
            </p>
          </section>
          <section>
            <h3 className="font-medium">Evidence</h3>
            {artifacts.length ? (
              <ul>
                {artifacts.map((item) => (
                  <li key={item.id}>
                    {item.kind} · {item.label} · {item.pathOrUrl}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">No recorded artifacts yet.</p>
            )}
          </section>
          <section>
            <h3 className="font-medium">Decisions</h3>
            {decisions.length ? (
              <ul>
                {decisions.slice(-20).map((item, index) => (
                  <li key={`${item.ts}-${index}`}>
                    {item.phase} · {item.decision} · {item.evidence} · {item.result}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">No decision log found.</p>
            )}
          </section>
        </div>
      </Modal>
      <Modal
        open={pinOpen}
        onClose={() => setPinOpen(false)}
        title="Pinned mode and finish condition"
        id="pin-dialog"
      >
        <div className="grid gap-3 text-xs">
          <label className="grid gap-1">
            Pinned instruction
            <Textarea value={pin} onChange={(e) => setPin(e.target.value)} />
          </label>
          <label className="grid gap-1">
            Pinned path
            <Input value={path} onChange={(e) => setPath(e.target.value)} />
          </label>
          <label className="grid gap-1">
            Finish condition
            <Textarea value={finish} onChange={(e) => setFinish(e.target.value)} />
          </label>
          <div className="flex justify-end">
            {app.error && <p role="alert">{app.error}</p>}
            <Button disabled={app.busy} onClick={() => void savePin()}>
              Save
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
