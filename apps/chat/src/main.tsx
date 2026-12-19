import { ActivityMark } from "./ActivityMark.tsx";
import { AsciiWaveBackground } from "./AsciiWaveBackground.tsx";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Tooltip } from "@base-ui/react/tooltip";
import {
  IconCommand,
  IconLayoutSidebar,
  IconLayoutSidebarRight,
  IconX,
  IconFolderPlus,
  IconPencilPlus,
} from "@tabler/icons-react";
import { useWorkspace } from "./workspace.ts";
import { Sidebar } from "./Sidebar.tsx";
import { TaskSummary } from "./TaskSummary.tsx";
import { Details } from "./Details.tsx";
import { Workflow } from "./Workflow.tsx";
import { Composer } from "./Composer.tsx";
import { Transcript } from "./Transcript.tsx";
import { Recovery, recoveryTarget } from "./Recovery.tsx";
import { Button, Hint } from "./components/ui/controls.tsx";
import { providerIds, type Workspace } from "./types.ts";
import { Creation } from "./Creation.tsx";

function Thread({
  app,
  requestId,
  showNavigation,
}: {
  app: Workspace;
  requestId: string | null;
  showNavigation: () => void;
}) {
  const current = app.current!;
  const phase = current.workflow?.phase;
  const [expanded, setExpanded] = useState(phase === "compare" || phase === "paused");
  const [focus, setFocus] = useState<{ mode: "handoff" | "revise" } | null>(null);
  useEffect(() => {
    setExpanded(phase === "compare" || phase === "paused");
  }, [phase]);
  const showing = !!phase && expanded && (!app.busy || app.active?.type === "workflows.synthesize");
  const target = recoveryTarget(current);
  return (
    <section id="chat" className="flex min-h-0 flex-1 flex-col">
      <Recovery key={target?.id} app={app} />
      {phase && (
        <Workflow
          app={app}
          expanded={showing}
          setExpanded={setExpanded}
          revise={() => {
            setExpanded(false);
            setFocus({ mode: "revise" });
          }}
          handoff={() => {
            showNavigation();
            setExpanded(false);
            setFocus({ mode: "handoff" });
          }}
        />
      )}
      <Transcript app={app} requestId={requestId} hidden={showing} />
      <div hidden={showing}>
        <Composer app={app} focus={focus} />
      </div>
    </section>
  );
}

function App() {
  const { app, requestId, loading } = useWorkspace();
  const [dark, setDark] = useState(() => localStorage.getItem("commander.theme") === "dark");
  const [nav, setNav] = useState(true);
  const [summary, setSummary] = useState(() => {
    const saved = localStorage.getItem("commander.summary");
    return saved === null ? window.innerWidth >= 1200 : saved === "open";
  });
  const [creation, setCreation] = useState<"thread" | "project" | null>(null);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    localStorage.setItem("commander.theme", dark ? "dark" : "light");
  }, [dark]);
  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (
        !(e.ctrlKey || e.metaKey) ||
        e.altKey ||
        e.shiftKey ||
        document.querySelector('[role="dialog"]')
      )
        return;
      if (e.key.toLowerCase() === "b") {
        e.preventDefault();
        setNav((v) => !v);
      }
      if (e.key.toLowerCase() === "n" && !app.busy) {
        e.preventDefault();
        setCreation(app.project ? "thread" : "project");
      }
    }
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [app.project, app.busy]);
  const current = app.current;
  return (
    <Tooltip.Provider delay={380}>
      <div className="flex h-dvh">
        {nav && (
          <Sidebar
            app={app}
            dark={dark}
            toggleTheme={() => setDark((d) => !d)}
            setCreation={setCreation}
          />
        )}
        {creation && (
          <Creation key={creation} app={app} creation={creation} setCreation={setCreation} />
        )}
        {providerIds.map((id) => (
          <datalist key={id} id={"models-" + id}>
            {app.providers.get(id)?.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        ))}
        <main className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
            <Hint label="Toggle sidebar · Ctrl B">
              <Button
                id="toggle-nav"
                aria-expanded={nav}
                aria-label="Toggle sidebar"
                variant="ghost"
                size="icon"
                onClick={() => setNav((v) => !v)}
              >
                <IconLayoutSidebar className="size-4" />
              </Button>
            </Hint>
            <span className="max-w-[25%] truncate text-muted-foreground">
              {app.project?.name ?? "Commander"}
            </span>
            {current && (
              <>
                <span className="text-muted-foreground/50">/</span>
                <h1 id="task-title" className="min-w-0 flex-1 truncate font-semibold">
                  {current.task.title}
                </h1>
                <span id="chat-tokens" className="text-xs tabular-nums text-muted-foreground">
                  {current.tokens}
                </span>
                <span id="task-status" className="text-xs capitalize text-muted-foreground">
                  {current.task.status}
                </span>
                <Details key={current.task.id} app={app} />
                <Hint label={summary ? "Hide summary" : "Show summary"}>
                  <Button
                    id="toggle-summary"
                    aria-label="Toggle summary"
                    aria-expanded={summary}
                    variant="ghost"
                    size="icon"
                    onClick={() => {
                      localStorage.setItem("commander.summary", summary ? "closed" : "open");
                      setSummary(!summary);
                    }}
                  >
                    <IconLayoutSidebarRight className="size-4" />
                  </Button>
                </Hint>
              </>
            )}
          </header>
          {app.error && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 border-b px-5 py-1 text-xs text-destructive"
            >
              {app.error}
              <Button
                variant="ghost"
                size="icon"
                aria-label="Dismiss error"
                onClick={() => app.notify("")}
              >
                <IconX />
              </Button>
            </div>
          )}
          {current ? (
            <Thread
              showNavigation={() => setNav(true)}
              app={app}
              requestId={requestId}
              key={current.task.id}
            />
          ) : (
            <section
              id="welcome"
              className="relative isolate grid flex-1 overflow-hidden place-content-center justify-items-center gap-4 text-center"
            >
              <AsciiWaveBackground />
              {loading ? <ActivityMark /> : <IconCommand size={34} stroke={1.6} />}
              <h1 className="text-xl font-semibold tracking-tight">
                {loading
                  ? "Opening workspace…"
                  : app.project
                    ? "What are you working on?"
                    : "Start with a project"}
              </h1>
              <p className="text-muted-foreground">
                {app.project
                  ? "Describe a feature, investigate a bug or start a chat."
                  : "Choose a local folder to start your first thread."}
              </p>
              <Button
                id="welcome-new-project"
                variant="default"
                disabled={loading}
                onClick={() => setCreation(app.project ? "thread" : "project")}
              >
                {app.project ? (
                  <>
                    <IconPencilPlus />
                    New thread
                  </>
                ) : (
                  <>
                    <IconFolderPlus />
                    Create a project
                  </>
                )}
              </Button>
            </section>
          )}
        </main>
        {current && summary && <TaskSummary key={current.task.id} current={current} />}
      </div>
    </Tooltip.Provider>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
