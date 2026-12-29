import { useEffect, useRef, useState } from "react";
import { IconCircleCheck } from "@tabler/icons-react";
import { dispatch, type Workspace } from "./types.ts";
import { Button, Checkbox, Input, Modal, Textarea } from "./components/ui/controls.tsx";

export function Creation({
  app,
  onClose,
  editingProject,
}: {
  app: Workspace;
  onClose: () => void;
  editingProject?: Workspace["project"];
}) {
  const [projectObjective, setProjectObjective] = useState(editingProject?.objective ?? "");
  const [error, setError] = useState("");
  const [rootPath, setRootPath] = useState(editingProject?.rootPath ?? "");
  const [repositories, setRepositories] = useState<readonly string[]>([]);
  const [repositoryLookup, setRepositoryLookup] = useState<"loading" | "available" | "unavailable">(
    "loading",
  );
  const editing = !!editingProject;
  const [repoReady, setRepoReady] = useState(false);
  const [emptyFolder, setEmptyFolder] = useState(false);
  const [githubRepo, setGithubRepo] = useState(editingProject?.githubRepo ?? "");
  // The value filled from the folder's remote, so a typed repository is never replaced.
  const linked = useRef("");
  const alreadySetUp =
    repoReady && [...app.providers.values()].some((status) => status.pstack?.installed);
  const close = () => {
    if (!app.navigationLocked) onClose();
  };
  useEffect(() => {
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
  }, []);
  useEffect(() => {
    // The startup provider list may predate a pstack install.
    void app.refreshProviders().catch(() => {});
  }, []);
  useEffect(() => {
    setRepoReady(false);
    setEmptyFolder(false);
    if (!rootPath.trim()) return;
    let active = true;
    void dispatch({ type: "projects.inspect", rootPath: rootPath.trim() })
      .then((value) => {
        if (!active || !("originRepo" in value)) return;
        setRepoReady(value.pstackRepoReady);
        setEmptyFolder(value.emptyFolder);
        // Linking is for new projects; Configure must not change a saved one.
        const found = editing ? "" : (value.originRepo ?? "");
        const previous = linked.current;
        linked.current = found;
        setGithubRepo((repo) => (!repo || repo === previous ? found : repo));
      })
      // A half-typed path is not an error.
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [editing, rootPath]);
  async function submit(data: FormData) {
    const get = (name: string) => String(data.get(name) ?? "").trim();
    setError("");
    try {
      if (editingProject) {
        await app.run({
          type: "projects.update",
          projectId: editingProject.id,
          name: get("name"),
          rootPath: get("root"),
          githubRepo: get("githubRepo"),
          pstackEnabled: data.has("pstackEnabled"),
          objective: projectObjective.trim(),
        });
        if (data.has("pstackEnabled") && !editingProject.pstackEnabled && !alreadySetUp) {
          onClose();
          void app.setupPstack(editingProject.id).catch((e) => app.notify(String(e)));
        }
      } else {
        // Ask at submit time: the dialog's last reading may be stale.
        const inspect = async () => {
          const value = await dispatch({ type: "projects.inspect", rootPath: get("root") });
          if (!("originRepo" in value)) throw Error("Could not read the project folder.");
          return value;
        };
        let folder = await inspect();
        if (folder.emptyFolder && get("githubRepo")) {
          await app.run({
            type: "projects.clone",
            githubRepo: get("githubRepo"),
            rootPath: get("root"),
          });
          folder = await inspect();
        }
        const ready =
          folder.pstackRepoReady &&
          [...app.providers.values()].some((status) => status.pstack?.installed);
        const created = await app.run({
          type: "projects.create",
          name: get("name"),
          rootPath: get("root"),
          githubRepo: get("githubRepo") || undefined,
          pstackEnabled: data.has("pstackEnabled"),
          objective: projectObjective.trim() || undefined,
        });
        if (data.has("pstackEnabled") && !ready && "project" in created) {
          onClose();
          // The setup turn streams in its own thread; failures show in the workspace.
          void app.setupPstack(created.project.id).catch((e) => app.notify(String(e)));
        }
      }
      onClose();
    } catch (e) {
      setError(String(e));
    }
  }
  return (
    <Modal
      id="project-dialog"
      open
      onClose={close}
      title={editing ? "Configure project" : "Create a project"}
    >
      <form
        id="project-form"
        className="grid gap-3 text-ui-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (!app.navigationLocked) void submit(new FormData(e.currentTarget));
        }}
      >
        <fieldset disabled={app.navigationLocked} className="grid min-w-0 gap-3">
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
              value={githubRepo}
              onChange={(e) => setGithubRepo(e.target.value)}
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
          {!editing && emptyFolder && githubRepo.trim() && (
            <p role="status" className="-mt-1.5 text-xs text-muted-foreground">
              {app.active?.type === "projects.clone"
                ? `Cloning ${githubRepo.trim()}…`
                : `${githubRepo.trim()} will be cloned into the local folder.`}
            </p>
          )}
          <label className="grid gap-1">
            Project objective (optional)
            <Textarea
              id="project-objective-input"
              rows={3}
              maxLength={20000}
              value={projectObjective}
              onChange={(e) => setProjectObjective(e.target.value)}
              placeholder="What do you want to accomplish?"
            />
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              name="pstackEnabled"
              aria-label="Set up pstack"
              defaultChecked={editingProject?.pstackEnabled}
            />
            Set up pstack for feature and bug threads
          </label>
          {alreadySetUp && (
            <p className="-mt-1.5 flex items-center gap-1.5 pl-6 text-xs text-muted-foreground">
              <IconCircleCheck aria-hidden="true" className="size-3.5 shrink-0" />
              Already set up in this folder, so no setup will run.
            </p>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <footer className="sticky bottom-0 flex justify-end gap-2 bg-card pt-1">
          <Button
            variant="ghost"
            onClick={app.active?.type === "projects.clone" ? app.stop : close}
          >
            Cancel
          </Button>
          <Button
            id="project-submit"
            type="submit"
            variant="default"
            disabled={app.navigationLocked}
          >
            {editing ? "Save project" : "Create project"}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
