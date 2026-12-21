import type { GitHubIssueRef } from "../../../packages/contracts/src/commander.ts";
import { GitHubIssues } from "./GitHubIssues.tsx";
import { ActivityMark } from "./ActivityMark.tsx";
import { useEffect, useState } from "react";
import { IconBug, IconGitBranch, IconMessage } from "@tabler/icons-react";
import { dispatch, providerIds, providerNames, type Workspace } from "./types.ts";
import { Button, Checkbox, Input, Modal, Select, Textarea } from "./components/ui/controls.tsx";

function suggest(text: string) {
  if (
    /\b(migration|recovery|concurrency|security|credentials|authentication|encryption|payment|data loss)\b/i.test(
      text,
    )
  )
    return 4;
  if (
    text.length > 700 ||
    /\b(architecture|redesign|cross-platform|distributed|multi[- ]?phase|refactor)\b/i.test(text)
  )
    return 3;
  return /\b(typo|spelling|rename|copy change|padding|spacing)\b/i.test(text) ? 1 : 2;
}
const kinds = [
  ["chat", "Chat", IconMessage],
  ["feature", "Feature", IconGitBranch],
  ["bug", "Bug", IconBug],
] as const;
export function Creation({
  app,
  creation,
  setCreation,
  editingProject,
}: {
  app: Workspace;
  creation: "project" | "thread";
  setCreation: (v: null) => void;
  editingProject?: Workspace["project"];
}) {
  const [kind, setKind] = useState<"feature" | "bug" | "chat">("chat");
  const [githubIssue, setGithubIssue] = useState<GitHubIssueRef>();
  const [objective, setObjective] = useState("");
  const [projectObjective, setProjectObjective] = useState(editingProject?.objective ?? "");
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [rootPath, setRootPath] = useState(editingProject?.rootPath ?? "");
  const [repositories, setRepositories] = useState<readonly string[]>([]);
  const [repositoryLookup, setRepositoryLookup] = useState<"loading" | "available" | "unavailable">(
    "loading",
  );
  const project = creation === "project";
  const editing = project && !!editingProject;
  const auto = suggest(title + " " + objective);
  const planning = app.active?.type === "workflows.plan";
  const close = () => {
    if (!app.navigationLocked) setCreation(null);
  };
  useEffect(() => {
    if (!project) return;
    const requestId = crypto.randomUUID();
    let active = true;
    void dispatch({ type: "projects.repositories" }, requestId)
      .then((value) => {
        if (!active) return;
        if (!("repositories" in value)) throw Error("Invalid repository list");
        setRepositories(value.repositories.map((repo) => repo.nameWithOwner));
        setRepositoryLookup("available");
      })
      .catch(() => {
        if (active) setRepositoryLookup("unavailable");
      });
    return () => {
      active = false;
      void window.commander.cancel(requestId).catch(() => {});
    };
  }, [project]);
  async function submit(data: FormData) {
    const get = (name: string) => String(data.get(name) ?? "").trim();
    const name = title.trim() || objective.trim().split("\n")[0].slice(0, 100);
    setError("");
    try {
      if (project) {
        if (editingProject)
          await app.run({
            type: "projects.update",
            projectId: editingProject.id,
            name: get("name"),
            rootPath: get("root"),
            githubRepo: get("githubRepo"),
            pstackEnabled: data.has("pstackEnabled"),
            objective: projectObjective.trim(),
          });
        else
          await app.run({
            type: "projects.create",
            name: get("name"),
            rootPath: get("root"),
            githubRepo: get("githubRepo") || undefined,
            pstackEnabled: data.has("pstackEnabled"),
            objective: projectObjective.trim() || undefined,
          });
      } else if (app.project) {
        if (!name) {
          setError("Describe the work or enter a thread name.");
          return;
        }
        const common = {
          projectId: app.project.id,
          title: name,
          objective: objective.trim(),
          finishCondition: get("finish") || undefined,
          pinnedInstruction: get("pin") || undefined,
        };
        if (kind === "chat") {
          const result = await app.run({
            type: "tasks.create",
            ...common,
            objective: common.objective || undefined,
            permissionProfile:
              get("permission") === "workspace-write" ? "workspace-write" : "read-only",
          });
          if (data.has("worktree") && "task" in result) {
            setCreation(null);
            await app.run({ type: "tasks.worktree.create", taskId: result.task.id });
          }
        } else {
          const planners = providerIds
            .filter((id) => data.getAll("plannerProvider").includes(id))
            .map((provider) => ({ provider, model: get("plannerModel-" + provider) || undefined }));
          if (!planners.length) {
            setError("Choose at least one planner.");
            return;
          }
          await app.run({
            type: "workflows.plan",
            githubIssue,
            ...common,
            kind,
            tier: (Number(get("tier")) || auto) as 1 | 2 | 3 | 4,
            planners,
            pstack: data.has("pstack"),
            useWorktrees: data.has("worktree"),
          });
        }
      }
      setCreation(null);
    } catch (e) {
      setError(String(e));
    }
  }
  return (
    <Modal
      id={project ? "project-dialog" : "task-dialog"}
      open
      onClose={close}
      title={
        project
          ? editing
            ? "Configure project"
            : "Create a project"
          : planning
            ? "Planning"
            : "New thread"
      }
      className={project ? "" : "w-[556px]"}
    >
      <form
        id={project ? "project-form" : "task-form"}
        className="grid gap-3 text-ui-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (!app.navigationLocked) void submit(new FormData(e.currentTarget));
        }}
      >
        <fieldset disabled={app.navigationLocked} hidden={planning} className="grid min-w-0 gap-3">
          {project ? (
            <>
              <label className="grid gap-1">
                Project name
                <Input
                  id="project-name-input"
                  name="name"
                  required
                  maxLength={256}
                  defaultValue={editingProject?.name}
                />
              </label>
              <label className="grid gap-1">
                Local folder
                <div className="flex gap-1">
                  <Input
                    id="project-root-input"
                    name="root"
                    required
                    placeholder="Absolute project path"
                    value={rootPath}
                    onChange={(e) => setRootPath(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      void window.commander
                        .chooseFolder(rootPath || undefined)
                        .then((folder) => {
                          if (folder) setRootPath(folder);
                        })
                        .catch((e) => setError(String(e)));
                    }}
                  >
                    Browse…
                  </Button>
                </div>
              </label>
              <label className="grid gap-1">
                GitHub repository (optional)
                <Input
                  name="githubRepo"
                  list="project-github-repositories"
                  placeholder="owner/repository or GitHub URL"
                  maxLength={180}
                  defaultValue={editingProject?.githubRepo}
                />
                <datalist id="project-github-repositories">
                  {repositories.map((repository) => (
                    <option key={repository} value={repository} />
                  ))}
                </datalist>
                {repositoryLookup === "loading" && (
                  <span className="text-xs text-muted-foreground">
                    Checking GitHub CLI repositories…
                  </span>
                )}
                {repositoryLookup === "unavailable" && (
                  <span className="text-xs text-muted-foreground">
                    Enter a repository manually, or sign in with gh auth login to see suggestions.
                  </span>
                )}
              </label>
            </>
          ) : (
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
              {kinds.map(([id, label, Icon]) => (
                <Button
                  className="creation-segment"
                  disabled={app.busy && id !== "chat"}
                  key={id}
                  data-value={id}
                  aria-pressed={kind === id}
                  variant={kind === id ? "outline" : "ghost"}
                  onClick={() => setKind(id)}
                >
                  <Icon />
                  {label}
                </Button>
              ))}
            </div>
          )}
          {!project && kind !== "chat" && app.project && (
            <GitHubIssues
              key={JSON.stringify([app.project.id, app.project.githubRepo])}
              app={app}
              project={app.project}
              selected={githubIssue}
              onClear={() => setGithubIssue(undefined)}
              onPick={(issue) => {
                if (!app.project?.githubRepo) return;
                setGithubIssue({ repo: app.project.githubRepo, number: issue.number });
                setTitle(issue.title.slice(0, 1000));
                setObjective(issue.body.slice(0, 20000));
              }}
            />
          )}
          <label className="grid gap-1">
            {project ? "Project objective (optional)" : "Description"}
            <Textarea
              id={project ? "project-objective-input" : "task-objective-input"}
              rows={3}
              maxLength={20000}
              value={project ? projectObjective : objective}
              onChange={(e) =>
                project ? setProjectObjective(e.target.value) : setObjective(e.target.value)
              }
              placeholder={
                kind === "bug"
                  ? "What happened, and what did you expect?"
                  : "What do you want to accomplish?"
              }
            />
          </label>
          {project && (
            <label className="flex items-center gap-2">
              <Checkbox
                name="pstackEnabled"
                aria-label="Set up pstack"
                defaultChecked={editingProject?.pstackEnabled}
              />
              Set up pstack for feature and bug threads
            </label>
          )}
          {!project && (
            <>
              <label className="grid grid-cols-[100px_1fr] items-center">
                Thread name
                <Input
                  id="task-title-input"
                  maxLength={1000}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Use the description"
                />
              </label>
              {kind !== "chat" && (
                <div className="grid grid-cols-[100px_1fr] items-center gap-y-2 border-t pt-3">
                  <label htmlFor="task-tier-input">Planning tier</label>
                  <Select id="task-tier-input" name="tier">
                    <option value="auto">Auto · T{auto} suggested</option>
                    {["Fast outline", "Balanced", "Deep comparison", "Manual review"].map(
                      (label, i) => (
                        <option value={i + 1} key={label}>
                          T{i + 1} · {label}
                        </option>
                      ),
                    )}
                  </Select>
                  <span className="self-start pt-1.5">Planners</span>
                  <div className="grid gap-1">
                    {providerIds.map((id) => (
                      <div key={id} className="grid grid-cols-[110px_1fr] items-center">
                        <label className="flex items-center gap-2">
                          <Checkbox
                            aria-label={providerNames[id] + " planner"}
                            name="plannerProvider"
                            value={id}
                            defaultChecked={id !== "antigravity"}
                          />
                          {providerNames[id]}
                        </label>
                        <Input
                          aria-label={providerNames[id] + " planner model"}
                          name={"plannerModel-" + id}
                          list={"models-" + id}
                          placeholder="Default model"
                          maxLength={256}
                        />
                      </div>
                    ))}
                  </div>
                  <label className="col-span-2 flex items-center gap-2">
                    <Checkbox
                      aria-label="Use pstack guidance"
                      id="task-pstack-input"
                      name="pstack"
                      key={app.project?.id}
                      defaultChecked={app.project?.pstackEnabled ?? false}
                    />
                    Use pstack guidance when available
                  </label>
                </div>
              )}
              <details className="border-t pt-2">
                <summary className="font-medium">Advanced settings</summary>
                <div className="mt-2 grid gap-2">
                  {kind === "chat" && (
                    <Select aria-label="Permission profile" name="permission">
                      <option value="read-only">Read-only</option>
                      <option value="workspace-write">Workspace write</option>
                    </Select>
                  )}
                  <Input
                    id="task-pin-input"
                    name="pin"
                    aria-label="Pinned instruction"
                    placeholder="Pinned instruction or standard prompt"
                    maxLength={8000}
                  />
                  <Input
                    id="task-finish-input"
                    name="finish"
                    aria-label="Finish condition"
                    placeholder="Finish condition"
                    maxLength={10000}
                  />
                  <label className="flex items-center gap-2">
                    <Checkbox id="task-worktree-input" name="worktree" />
                    Use isolated Git worktrees from committed files
                  </label>
                </div>
              </details>
            </>
          )}
        </fieldset>
        {app.active?.type === "workflows.plan" && (
          <div role="status">
            {app.active.planners.map((route) => {
              const start = app.events.find(
                (e) => e.type === "turn.prepared" && e.provider === route.provider,
              );
              const finish =
                start && "turnId" in start
                  ? app.events.find((e) => e.type === "turn.finished" && e.turnId === start.turnId)
                  : null;
              return (
                <div key={route.provider} className="flex justify-between border-b py-2">
                  {providerNames[route.provider]}
                  <span>
                    {finish?.type === "turn.finished" ? (
                      finish.outcome
                    ) : start ? (
                      <>
                        <ActivityMark /> Running
                      </>
                    ) : (
                      "Waiting"
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <footer className="sticky bottom-0 flex justify-end gap-2 bg-card pt-1">
          <Button variant="ghost" onClick={planning ? app.stop : close}>
            {planning ? "Stop planning" : "Cancel"}
          </Button>
          {!planning && (
            <Button
              id={project ? "project-submit" : "task-submit"}
              type="submit"
              variant="default"
              disabled={app.navigationLocked}
            >
              {project
                ? editing
                  ? "Save project"
                  : "Create project"
                : kind === "chat"
                  ? "Create thread"
                  : "Start planning"}
            </Button>
          )}
        </footer>
      </form>
    </Modal>
  );
}
