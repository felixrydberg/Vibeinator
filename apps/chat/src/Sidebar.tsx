import { ActivityMark } from "./ActivityMark.tsx";
import { useEffect, useState } from "react";
import {
  IconFolder,
  IconFolderOpen,
  IconPlus,
  IconPencilPlus,
  IconSearch,
  IconMessage,
  IconCircleCheck,
  IconAlertCircle,
  IconAlertTriangle,
  IconStarFilled,
  IconSettings,
  IconPin,
  IconArchive,
  IconTrash,
} from "@tabler/icons-react";
import { dispatch, type Workspace } from "./types.ts";
import { Button, Hint, Input, Modal, cn } from "./components/ui/controls.tsx";
import { Providers } from "./Providers.tsx";
import type { CommanderMessage } from "../../../packages/contracts/src/commander.ts";

export function Sidebar({
  app,
  dark,
  toggleTheme,
  onNewThread,
  onNewProject,
  onConfigureProject,
}: {
  app: Workspace;
  dark: boolean;
  toggleTheme: () => void;
  onNewThread: () => void;
  onNewProject: () => void;
  onConfigureProject: (project: NonNullable<Workspace["project"]>) => void;
}) {
  const [query, setQuery] = useState("");
  const { navigationLocked, runningTasks } = app;
  const [projectMenu, setProjectMenu] = useState<{
    id: string;
    name: string;
    x: number;
    y: number;
  } | null>(null);
  const [threadMenu, setThreadMenu] = useState<{
    id: string;
    name: string;
    x: number;
    y: number;
  } | null>(null);
  const [deleteThread, setDeleteThread] = useState<{ id: string; name: string } | null>(null);
  const [dirtyArchive, setDirtyArchive] = useState<{
    taskId: string;
    name: string;
    message: string;
  } | null>(null);
  const [deleteProject, setDeleteProject] = useState<NonNullable<Workspace["project"]> | null>(
    null,
  );
  function archiveTask(task: { id: string; title: string }, archived: boolean) {
    void app.run({ type: "tasks.archive", taskId: task.id, archived }).catch((error) => {
      if (archived && error instanceof Error && error.cause === "WORKTREE_DIRTY") {
        setDirtyArchive({ taskId: task.id, name: task.title, message: error.message });
        return;
      }
      app.notify(String(error));
    });
  }
  const [pinnedProjects, setPinnedProjects] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("commander.pinnedProjects") ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const [matches, setMatches] = useState<readonly CommanderMessage[]>([]);
  useEffect(() => {
    let current = true;
    const projectId = app.project?.id;
    setMatches([]);
    if (!query.trim() || !projectId) return;
    const timer = setTimeout(
      () =>
        void dispatch({ type: "history.search", projectId, query: query.trim(), limit: 30 })
          .then((v) => {
            if (current && "messages" in v) setMatches(v.messages ?? []);
          })
          .catch((e) => {
            if (current) app.notify(String(e));
          }),
      180,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, app.project?.id, app.notify]);
  useEffect(() => {
    if (!projectMenu && !threadMenu) return;
    const close = () => {
      setProjectMenu(null);
      setThreadMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", key);
    };
  }, [projectMenu, threadMenu]);
  return (
    <aside
      aria-label="Workspace"
      className="sidebar flex h-full w-60 shrink-0 flex-col gap-2 overflow-auto border-r bg-sidebar p-2.5"
    >
      <header className="mb-1 flex items-center gap-2 px-1.5">
        <img src="./commander-icon.svg" alt="" aria-hidden="true" className="size-[19px]" />
        <strong className="font-semibold tracking-tight">Commander</strong>
      </header>
      <Button
        id="new-task"
        variant="ghost"
        className="justify-start gap-2 px-2 text-ui"
        disabled={navigationLocked}
        onClick={onNewThread}
      >
        <IconPencilPlus className="size-4" />
        New thread
        <kbd className="ml-auto font-sans text-[11px] font-normal text-muted-foreground">
          Ctrl N
        </kbd>
      </Button>
      <label className="relative">
        <IconSearch className="absolute top-1.5 left-2 text-muted-foreground" size={15} />
        <Input
          type="search"
          aria-label="Search threads and messages"
          id="history-query"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search threads"
          className="border-transparent bg-transparent pl-8 hover:bg-muted"
        />
      </label>
      <div className="mt-2 flex items-center justify-between pl-2 text-xs font-medium text-muted-foreground">
        Projects
        <Hint label="Create project">
          <Button
            id="new-project"
            aria-label="Create project"
            size="icon"
            variant="ghost"
            disabled={app.busy}
            onClick={onNewProject}
          >
            <IconPlus />
          </Button>
        </Hint>
      </div>
      <nav
        id="projects"
        aria-label="Projects"
        className="min-h-24 flex-1 space-y-1 overflow-y-auto"
      >
        {app.projects.map((project) => {
          const active = project.id === app.project?.id;
          const threads = active
            ? app.tasks
            : [...new Map([...app.unreadTasks, ...runningTasks]).values()].filter(
                (t) => t.projectId === project.id,
              );
          const Folder = active ? IconFolderOpen : IconFolder;
          return (
            <div key={project.id} className="group/project relative">
              <Button
                className="item-button min-h-5 w-full justify-start gap-1 rounded-md px-1 pr-7"
                variant="ghost"
                aria-expanded={active}
                disabled={navigationLocked}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!app.busy)
                    setProjectMenu({
                      id: project.id,
                      name: project.name,
                      x: event.clientX,
                      y: event.clientY,
                    });
                }}
                onClick={() => {
                  setQuery("");
                  void app.selectProject(project.id);
                }}
              >
                <Folder />
                <span className="truncate">{project.name}</span>
              </Button>
              {(active || threads.length > 0) && !app.archivedOnly && (
                <div
                  id={active ? "tasks" : undefined}
                  className="ml-3.5 mt-1 space-y-1 border-l border-border/70 py-0.5 pl-2"
                >
                  {threads
                    .filter(
                      (t) =>
                        runningTasks.has(t.id) ||
                        t.title.toLowerCase().includes(query.trim().toLowerCase()),
                    )
                    .map((t) => {
                      const selected = app.current?.task.id === t.id;
                      const running = runningTasks.has(t.id);
                      const waiting = app.approvals.some(
                        (a) => a.state === "pending" && a.taskId === t.id,
                      );
                      const Icon =
                        t.status === "completed"
                          ? IconCircleCheck
                          : t.status === "blocked" || t.status === "paused"
                            ? IconAlertCircle
                            : IconMessage;
                      return (
                        <div key={t.id} className="group/thread relative">
                          <Button
                            title={t.title + " · " + t.status}
                            className={cn(
                              "item-button min-h-5 w-full justify-start gap-1 rounded-md px-1 pr-7 font-normal",
                              selected && "bg-accent font-medium",
                            )}
                            variant="ghost"
                            aria-current={selected}
                            disabled={navigationLocked}
                            onClick={() => void app.selectTask(t.id)}
                            onContextMenu={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              if (!app.busy)
                                setThreadMenu({
                                  id: t.id,
                                  name: t.title,
                                  x: event.clientX,
                                  y: event.clientY,
                                });
                            }}
                          >
                            <span className="grid size-[18px] shrink-0 place-items-center">
                              {waiting ? (
                                <IconAlertTriangle
                                  aria-hidden="true"
                                  className="size-3.5 text-amber-600 dark:text-amber-400"
                                />
                              ) : running ? (
                                <>
                                  <ActivityMark />
                                  <span className="sr-only">Running</span>
                                </>
                              ) : app.unreadTasks.has(t.id) ? (
                                <>
                                  <IconStarFilled className="size-3.5 text-blue-500 dark:text-blue-400" />
                                  <span className="sr-only">Unread</span>
                                </>
                              ) : (
                                <Icon
                                  aria-label={t.status}
                                  className={cn(
                                    "size-3.5 text-muted-foreground",
                                    Icon === IconAlertCircle && "text-destructive",
                                  )}
                                />
                              )}
                            </span>
                            <span className="truncate">{t.title}</span>
                            {waiting && (
                              <span className="ml-auto shrink-0 text-xs text-amber-600 dark:text-amber-400">
                                Needs approval
                              </span>
                            )}
                          </Button>
                          {!running && !waiting && !t.archivedAt && (
                            <button
                              type="button"
                              aria-label={`Archive thread ${t.title}`}
                              title="Archive thread"
                              className="absolute top-1/2 right-1 grid size-5 -translate-y-1/2 place-items-center rounded-sm text-muted-foreground opacity-0 group-hover/thread:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100"
                              disabled={app.busy || navigationLocked}
                              onClick={() => archiveTask(t, true)}
                            >
                              <IconArchive size={14} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  {!threads.length && (
                    <p className="p-2 text-xs text-muted-foreground">
                      {app.archivedOnly ? "No archived threads" : "No threads yet"}
                    </p>
                  )}
                  {active &&
                    matches.map((m) => (
                      <button
                        type="button"
                        className="block w-full truncate rounded-sm p-2 text-left text-xs hover:bg-accent"
                        key={m.id}
                        disabled={navigationLocked}
                        onClick={() => {
                          void app.selectTask(m.taskId);
                          setQuery("");
                        }}
                      >
                        {m.content}
                      </button>
                    ))}
                </div>
              )}
            </div>
          );
        })}
      </nav>
      {projectMenu && (
        <div
          role="menu"
          aria-label={`${projectMenu.name} project options`}
          className="fixed z-[100] min-w-44 rounded-md border bg-card p-1 text-ui-sm shadow-lg"
          style={{ left: projectMenu.x, top: projectMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
            onClick={() => {
              const selected = app.projects.find((item) => item.id === projectMenu.id);
              setProjectMenu(null);
              if (selected) onConfigureProject(selected);
            }}
          >
            <IconSettings size={15} /> Configure project
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
            onClick={() => {
              const id = projectMenu.id;
              const next = pinnedProjects.includes(id)
                ? pinnedProjects.filter((item) => item !== id)
                : [...pinnedProjects, id];
              setPinnedProjects(next);
              localStorage.setItem("commander.pinnedProjects", JSON.stringify(next));
              setProjectMenu(null);
            }}
          >
            <IconPin size={15} />
            {pinnedProjects.includes(projectMenu.id) ? "Unpin project" : "Pin project"}
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
            onClick={() => {
              setProjectMenu(null);
              const selected = app.projects.find((item) => item.id === projectMenu.id);
              if (selected)
                void window.commander
                  .openFolder(selected.rootPath)
                  .catch((error) => app.notify(String(error)));
            }}
          >
            <IconFolderOpen size={15} />
            Open in Explorer
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
            onClick={() => {
              setProjectMenu(null);
              if (projectMenu.id !== app.project?.id) {
                app.notify("Select this project before archiving its chats.");
                return;
              }
              void (async () => {
                for (const task of app.tasks)
                  await app.run({ type: "tasks.update", taskId: task.id, status: "completed" });
              })().catch((error) => app.notify(String(error)));
            }}
          >
            <IconArchive size={15} />
            Archive chats
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-destructive hover:bg-muted"
            onClick={() => {
              const selected = app.projects.find((item) => item.id === projectMenu.id);
              setProjectMenu(null);
              if (selected) setDeleteProject(selected);
            }}
          >
            <IconTrash size={15} />
            Delete project…
          </button>
        </div>
      )}
      {threadMenu && (
        <div
          role="menu"
          aria-label={`${threadMenu.name} thread options`}
          className="fixed z-[100] min-w-44 rounded-md border bg-card p-1 text-ui-sm shadow-lg"
          style={{ left: threadMenu.x, top: threadMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <button
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left hover:bg-muted"
            onClick={() => {
              const task = app.tasks.find((item) => item.id === threadMenu.id);
              setThreadMenu(null);
              if (task) archiveTask(task, !task.archivedAt);
            }}
          >
            <IconArchive size={15} />
            {app.tasks.find((item) => item.id === threadMenu.id)?.archivedAt
              ? "Unarchive thread"
              : "Archive thread"}
          </button>
          <button
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-destructive hover:bg-muted"
            onClick={() => {
              setDeleteThread(threadMenu);
              setThreadMenu(null);
            }}
          >
            <IconTrash size={15} />
            Delete thread…
          </button>
        </div>
      )}
      {deleteProject && (
        <div
          className="fixed inset-0 z-[110] grid place-items-center bg-black/35 p-4"
          role="presentation"
        >
          <section
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="delete-project-title"
            className="w-full max-w-md rounded-xl border bg-card p-5 shadow-xl"
          >
            <h2 id="delete-project-title" className="text-base font-semibold">
              Delete “{deleteProject.name}” permanently?
            </h2>
            <p className="mt-2 text-sm text-muted-foreground">
              This removes the project from the active project list. Its chats and history are
              retained. Files in the project folder are not deleted.
            </p>
            <footer className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setDeleteProject(null)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  void app
                    .run({ type: "projects.delete", projectId: deleteProject.id })
                    .then(() => setDeleteProject(null))
                    .catch((error) => app.notify(String(error)));
                }}
              >
                <IconTrash size={14} />
                Remove project
              </Button>
            </footer>
          </section>
        </div>
      )}
      {deleteThread && (
        <div className="fixed inset-0 z-[110] grid place-items-center bg-black/35 p-4">
          <section
            role="alertdialog"
            aria-modal="true"
            className="w-full max-w-md rounded-xl border bg-card p-5 shadow-xl"
          >
            <h2 className="text-base font-semibold">Delete “{deleteThread.name}”?</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              This removes the thread from the active list. Its history is retained in Commander
              storage.
            </p>
            <footer className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setDeleteThread(null)}>Cancel</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  void app
                    .run({ type: "tasks.delete", taskId: deleteThread.id })
                    .then(() => setDeleteThread(null))
                    .catch((error) => app.notify(String(error)));
                }}
              >
                <IconTrash size={14} />
                Delete thread
              </Button>
            </footer>
          </section>
        </div>
      )}
      <Modal
        id="dirty-worktree-archive-dialog"
        open={dirtyArchive !== null}
        onClose={() => setDirtyArchive(null)}
        title={dirtyArchive ? `Archive “${dirtyArchive.name}”?` : ""}
      >
        {dirtyArchive && (
          <>
            <p className="text-sm text-muted-foreground">
              This thread’s worktree has uncommitted or untracked changes. Discarding them
              permanently deletes those changes from the worktree directory. Chat history is
              retained in Commander storage, and unmerged commits remain on the branch.
            </p>
            <p className="mt-3 rounded-md border bg-muted/50 px-3 py-2 text-xs break-all text-muted-foreground">
              {dirtyArchive.message}
            </p>
            <footer className="mt-5 flex justify-end gap-2">
              <Button onClick={() => setDirtyArchive(null)}>Cancel</Button>
              <Button
                variant="destructive"
                disabled={app.busy}
                onClick={() => {
                  void app
                    .run({
                      type: "tasks.archive",
                      taskId: dirtyArchive.taskId,
                      archived: true,
                      force: true,
                    })
                    .then(() => setDirtyArchive(null))
                    .catch((error) => app.notify(String(error)));
                }}
              >
                <IconTrash size={14} />
                Discard changes &amp; archive
              </Button>
            </footer>
          </>
        )}
      </Modal>
      <Providers app={app} dark={dark} toggleTheme={toggleTheme} />
    </aside>
  );
}
