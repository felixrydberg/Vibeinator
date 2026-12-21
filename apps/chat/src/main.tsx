import { ActivityMark } from "./ActivityMark.tsx";
import { AsciiWaveBackground } from "./AsciiWaveBackground.tsx";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Tooltip } from "@base-ui/react/tooltip";
import {
  IconLayoutSidebar,
  IconLayoutSidebarRight,
  IconX,
  IconFolderPlus,
  IconPencilPlus,
  IconAlertTriangle,
} from "@tabler/icons-react";
import { useWorkspace } from "./workspace.ts";
import { Sidebar } from "./Sidebar.tsx";
import { TaskSummary } from "./TaskSummary.tsx";
import { Details } from "./Details.tsx";
import { Workflow } from "./Workflow.tsx";
import { Composer } from "./Composer.tsx";
import { Transcript } from "./Transcript.tsx";
import { Recovery, recoveryTarget } from "./Recovery.tsx";
import { Button, Hint, cn } from "./components/ui/controls.tsx";
import { providerIds, type Workspace } from "./types.ts";
import { Creation } from "./Creation.tsx";
import type { CommanderTaskUsage } from "../../../packages/contracts/src/commander.ts";
import { cacheHitPercent } from "../../../packages/shared/src/usageDisplay.ts";

function usageCount(value: number | null | undefined): string {
  return value === null || value === undefined ? "Unavailable" : value.toLocaleString();
}

function UsageRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-6">
      <span className="text-muted-foreground">{label}</span>
      <span>{value}</span>
    </div>
  );
}

function TokenUsageHint({ summary, usage }: { summary: string; usage: CommanderTaskUsage | null }) {
  const cacheHit = usage ? cacheHitPercent(usage) : null;
  const panel = (
    <div className="grid min-w-64 gap-3 rounded-lg border bg-card p-3 text-ui-sm text-foreground shadow-xl">
      <div className="flex items-center justify-between gap-6">
        <span className="font-semibold">Token usage</span>
        <span className="tabular-nums text-muted-foreground">
          {usage && usage.totalTokens !== null
            ? `${usage.totalTokens.toLocaleString()} tok`
            : "Unavailable"}
        </span>
      </div>
      <div className="grid gap-1.5 tabular-nums">
        {cacheHit !== null &&
        usage &&
        usage.input.tokens !== null &&
        usage.cachedInput.tokens !== null ? (
          <>
            <UsageRow label="Cache hit" value={`${Math.round(cacheHit)}%`} />
            <UsageRow
              label="Uncached input"
              value={usageCount(usage.input.tokens - usage.cachedInput.tokens)}
            />
            <UsageRow label="Cached input" value={usageCount(usage.cachedInput.tokens)} />
          </>
        ) : (
          <>
            <UsageRow label="Input" value={usageCount(usage?.input.tokens)} />
            <UsageRow label="Cached input" value={usageCount(usage?.cachedInput.tokens)} />
          </>
        )}
        <UsageRow label="Output" value={usageCount(usage?.output.tokens)} />
        {usage?.outputRate && (
          <UsageRow
            label="Output rate"
            value={`${usage.outputRate.tokensPerSecond.toLocaleString(undefined, { maximumFractionDigits: 2 })} tok/s · ${usage.outputRate.measuredTurns} turn${usage.outputRate.measuredTurns === 1 ? "" : "s"}`}
          />
        )}
      </div>
      {usage && (
        <div className="grid gap-1 border-t pt-2 text-muted-foreground">
          <span>
            Input {usage.input.reportedTurns}/{usage.turnCount} turns · Cached input{" "}
            {usage.cachedInput.reportedTurns}/{usage.turnCount} turns · Output{" "}
            {usage.output.reportedTurns}/{usage.turnCount} turns
          </span>
          {usage.outputRate && <span>Turn average includes provider startup and tool time.</span>}
        </div>
      )}
    </div>
  );
  return (
    <Tooltip.Provider delay={120}>
      <Hint
        label={panel}
        side="top"
        align="end"
        popupClassName="rounded-lg border-0 bg-transparent p-0 text-foreground shadow-none"
      >
        <button
          id="chat-tokens"
          type="button"
          aria-label="Token usage details"
          className="shrink-0 rounded-sm border-0 bg-transparent px-1 text-left text-ui-sm tabular-nums text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [-webkit-app-region:no-drag]"
        >
          {summary}
        </button>
      </Hint>
    </Tooltip.Provider>
  );
}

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
  const streaming =
    app.active?.type.startsWith("turns.") ||
    app.active?.type === "workflows.implement" ||
    app.active?.type === "workflows.verify";
  return (
    <section id="chat" className="relative isolate flex min-h-0 flex-1 flex-col">
      {!showing && !current.messages.length && !streaming && <AsciiWaveBackground />}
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
      {current.task.archivedAt ? (
        <div className="mx-auto w-full max-w-[820px] px-6 pb-5 pt-2">
          <div
            role="status"
            className="flex items-center justify-between gap-4 rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4 shadow-xs"
          >
            <div className="flex min-w-0 items-start gap-3">
              <IconAlertTriangle
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <div className="min-w-0">
                <p className="text-sm font-medium">This chat is archived</p>
                <p className="text-xs text-muted-foreground">
                  Messages are disabled until you reopen it.
                </p>
              </div>
            </div>
            <Button
              id="reopen-archived-thread"
              aria-label="Reopen archived chat"
              variant="default"
              disabled={app.busy}
              onClick={() =>
                void app
                  .run({ type: "tasks.archive", taskId: current.task.id, archived: false })
                  .catch((error) => app.notify(String(error)))
              }
            >
              Reopen chat
            </Button>
          </div>
        </div>
      ) : (
        <div hidden={showing}>
          <Composer
            app={app}
            focus={focus}
            footerEnd={<TokenUsageHint summary={current.tokens} usage={current.tokenUsage} />}
          />
        </div>
      )}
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
  const [editingProject, setEditingProject] = useState<Workspace["project"]>(null);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    localStorage.setItem("commander.theme", dark ? "dark" : "light");
    void window.commander.setTitleBarTheme(dark);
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
            onConfigureProject={(project) => {
              setEditingProject(project);
              setCreation("project");
            }}
          />
        )}
        {creation && (
          <Creation
            key={creation + (editingProject?.id ?? "")}
            app={app}
            creation={creation}
            setCreation={(value) => {
              setCreation(value);
              if (!value) setEditingProject(null);
            }}
            editingProject={editingProject}
          />
        )}
        {providerIds.map((id) => (
          <datalist key={id} id={"models-" + id}>
            {app.providers.get(id)?.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        ))}
        <main className="flex min-w-0 flex-1 flex-col">
          <header
            className={cn(
              "window-controls-safe-area-start flex h-10 shrink-0 items-center gap-3 border-b bg-background [-webkit-app-region:drag]",
              !summary && "window-controls-safe-area-end",
              summary && "pr-4",
            )}
          >
            <Hint label="Toggle sidebar · Ctrl B">
              <Button
                id="toggle-nav"
                aria-expanded={nav}
                aria-label="Toggle sidebar"
                variant="ghost"
                size="icon"
                className="[-webkit-app-region:no-drag]"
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
                <span id="task-status" className="text-xs capitalize text-muted-foreground">
                  {current.task.status}
                </span>
                <div className="[-webkit-app-region:no-drag]">
                  <Details key={current.task.id} app={app} />
                </div>
                <Hint label={summary ? "Hide summary" : "Show summary"}>
                  <Button
                    id="toggle-summary"
                    aria-label="Toggle summary"
                    aria-expanded={summary}
                    variant="ghost"
                    size="icon"
                    className="[-webkit-app-region:no-drag]"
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
              {loading ? (
                <ActivityMark />
              ) : (
                <img src="./commander-icon.svg" alt="" aria-hidden="true" className="size-[34px]" />
              )}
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
