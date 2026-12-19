import { ActivityMark } from "./ActivityMark.tsx";
import { useEffect, useState } from "react";
import {
  IconCommand,
  IconFolder,
  IconFolderOpen,
  IconPlus,
  IconPencilPlus,
  IconSearch,
  IconSun,
  IconMoon,
  IconMessage,
  IconCircleCheck,
  IconAlertCircle,
} from "@tabler/icons-react";
import { dispatch, type Workspace } from "./types.ts";
import { Button, Hint, Input, cn } from "./components/ui/controls.tsx";
import { Providers } from "./Providers.tsx";
import type { CommanderMessage } from "../../../packages/contracts/src/commander.ts";

export function Sidebar({
  app,
  dark,
  toggleTheme,
  setCreation,
}: {
  app: Workspace;
  dark: boolean;
  toggleTheme: () => void;
  setCreation: (v: "project" | "thread" | null) => void;
}) {
  const [query, setQuery] = useState("");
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
  return (
    <aside
      aria-label="Workspace"
      className="sidebar flex h-full w-60 shrink-0 flex-col gap-2 overflow-auto border-r bg-sidebar p-2.5"
    >
      <header className="mb-1 flex items-center gap-2 px-1.5">
        <IconCommand size={19} />
        <strong className="font-semibold tracking-tight">Commander</strong>
        <Hint label={dark ? "Light theme" : "Dark theme"}>
          <Button
            id="theme-toggle"
            aria-label="Toggle theme"
            className="ml-auto"
            size="icon"
            variant="ghost"
            onClick={toggleTheme}
          >
            {dark ? <IconSun /> : <IconMoon />}
          </Button>
        </Hint>
      </header>
      <Button
        id="new-task"
        variant="ghost"
        className="justify-start gap-2 px-2 text-ui"
        disabled={app.busy}
        onClick={() => setCreation(app.project ? "thread" : "project")}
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
            onClick={() => setCreation("project")}
          >
            <IconPlus />
          </Button>
        </Hint>
      </div>
      <nav id="projects" aria-label="Projects" className="min-h-24 flex-1 overflow-y-auto">
        {app.projects.map((project) => {
          const active = project.id === app.project?.id;
          const Folder = active ? IconFolderOpen : IconFolder;
          return (
            <div key={project.id}>
              <Button
                className="item-button w-full justify-start gap-2 px-2"
                variant="ghost"
                aria-expanded={active}
                disabled={app.busy}
                onClick={() => {
                  setQuery("");
                  void app.selectProject(project.id);
                }}
              >
                <Folder />
                <span className="truncate">{project.name}</span>
              </Button>
              {active && (
                <div id="tasks" className="ml-3.5 border-l pl-1">
                  {app.tasks
                    .filter((t) => t.title.toLowerCase().includes(query.trim().toLowerCase()))
                    .map((t) => {
                      const selected = app.current?.task.id === t.id;
                      const running =
                        selected &&
                        !!app.active &&
                        (app.active.type.startsWith("turns.") ||
                          app.active.type === "workflows.implement" ||
                          app.active.type === "workflows.verify");
                      const Icon =
                        t.status === "completed"
                          ? IconCircleCheck
                          : t.status === "blocked" || t.status === "paused"
                            ? IconAlertCircle
                            : IconMessage;
                      return (
                        <Button
                          key={t.id}
                          title={t.title + " · " + t.status}
                          className={cn(
                            "item-button w-full justify-start gap-2 px-2 font-normal",
                            selected && "bg-accent font-medium",
                          )}
                          variant="ghost"
                          aria-current={selected}
                          disabled={app.busy}
                          onClick={() => void app.selectTask(t.id)}
                        >
                          {running ? (
                            <>
                              <ActivityMark />
                              <span className="sr-only">Running</span>
                            </>
                          ) : (
                            <Icon
                              aria-label={t.status}
                              className={cn(
                                "text-muted-foreground",

                                Icon === IconAlertCircle && "text-destructive",
                              )}
                            />
                          )}
                          <span className="truncate">{t.title}</span>
                        </Button>
                      );
                    })}
                  {!app.tasks.length && (
                    <p className="p-2 text-xs text-muted-foreground">No threads yet</p>
                  )}
                  {matches.map((m) => (
                    <button
                      type="button"
                      className="block w-full truncate rounded-sm p-2 text-left text-xs hover:bg-accent"
                      key={m.id}
                      disabled={app.busy}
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
      <Providers app={app} />
    </aside>
  );
}
