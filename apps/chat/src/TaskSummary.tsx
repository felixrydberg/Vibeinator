import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  IconArrowLeft,
  IconFileDiff,
  IconGitBranch,
  IconRefresh,
  IconRobot,
} from "@tabler/icons-react";
import type {
  CommanderGitDiff,
  CommanderGitSummary,
  CommanderSubagent,
  CommanderTaskOverview,
} from "../../../packages/contracts/src/commander.ts";
import { ActivityMark } from "./ActivityMark.tsx";
import { Button, Hint, Modal, cn } from "./components/ui/controls.tsx";
import { MessageDetails } from "./MessageDetails.tsx";
import { dispatch, providerNames, type Snapshot } from "./types.ts";

const FileDiff = memo(function FileDiff({ taskId, path }: { taskId: string; path: string }) {
  const [diff, setDiff] = useState<CommanderGitDiff | null>();
  useEffect(() => {
    let active = true;
    void dispatch({ type: "tasks.diff", taskId, path })
      .then((result) => {
        if (active) setDiff("diff" in result ? result.diff : null);
      })
      .catch(() => {
        if (active) setDiff(null);
      });
    return () => {
      active = false;
    };
  }, [taskId, path]);
  if (diff === undefined) return <ActivityMark />;
  if (!diff) return <p>Diff unavailable. Refresh the summary to check for changes.</p>;
  return (
    <>
      <pre className="max-h-[70dvh] overflow-auto rounded-md border bg-background py-2 text-ui-sm leading-5">
        <code className="block w-max min-w-full">
          {diff.patch.split(/(?<=\n)/u).map((line, i) => (
            <span
              key={i}
              className={cn(
                "block px-3",
                line.startsWith("+") && "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
                line.startsWith("-") && "bg-red-500/10 text-destructive",
                line.startsWith("@@") && "bg-muted text-muted-foreground",
              )}
            >
              {line}
            </span>
          ))}
        </code>
      </pre>
      {diff.truncated && <p className="mt-2 text-muted-foreground">Showing a partial diff.</p>}
    </>
  );
});

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="flex shrink-0 gap-1.5 font-normal tabular-nums">
      <span className="text-emerald-700 dark:text-emerald-400">+{added}</span>
      <span className="text-destructive">−{removed}</span>
    </span>
  );
}

function Changes({ taskId, git }: { taskId: string; git: CommanderGitSummary }) {
  const [path, setPath] = useState<string>();
  return (
    <section
      className={cn(
        "flex min-h-32 flex-col gap-2 border-b p-3",
        git.available && git.truncated && "min-h-44",
      )}
    >
      <h3 className="flex flex-wrap items-center gap-x-2 px-1 font-semibold">
        Git changes
        {git.available && git.files.length > 0 && (
          <>
            <span className="mr-auto text-muted-foreground">
              {git.files.length}
              {git.truncated && "+"}
            </span>
            {git.files.some((f) => f.added !== null) && (
              <Counts
                added={git.files.reduce((sum, file) => sum + (file.added ?? 0), 0)}
                removed={git.files.reduce((sum, file) => sum + (file.removed ?? 0), 0)}
              />
            )}
          </>
        )}
      </h3>
      {!git.available ? (
        <p className="px-1 text-muted-foreground">Git unavailable for this folder.</p>
      ) : (
        <>
          {git.branch && (
            <div className="flex items-center gap-1.5 px-1 text-muted-foreground">
              <IconGitBranch size={14} />
              <span className="truncate" title={git.branch}>
                {git.branch}
              </span>
            </div>
          )}
          {!git.files.length && !git.truncated && (
            <p className="px-1 text-muted-foreground">No local changes.</p>
          )}
          <div id="summary-files" className="overflow-y-auto">
            {git.files.map((file) => (
              <Button
                key={file.path}
                variant="ghost"
                className="w-full justify-start px-1 font-normal disabled:opacity-100"
                disabled={file.untracked}
                title={file.path}
                aria-label={file.untracked ? undefined : "View diff for " + file.path}
                onClick={() => setPath(file.path)}
              >
                <IconFileDiff className="text-muted-foreground" />
                <span className="mr-auto truncate text-left" dir="rtl">
                  <bdi dir="ltr">{file.path}</bdi>
                </span>
                {file.added !== null && file.removed !== null ? (
                  <Counts added={file.added} removed={file.removed} />
                ) : (
                  <span className="text-muted-foreground">
                    {file.untracked ? "Untracked" : "Binary"}
                  </span>
                )}
              </Button>
            ))}
          </div>
          {git.truncated && (
            <p className="px-1 text-muted-foreground">Showing a partial file list.</p>
          )}
        </>
      )}
      {path && (
        <Modal
          open
          onClose={() => setPath(undefined)}
          id="summary-diff"
          title="Git diff"
          className="w-[920px]"
        >
          <p className="mb-3 break-all font-mono text-ui-sm">{path}</p>
          <FileDiff taskId={taskId} path={path} />
        </Modal>
      )}
    </section>
  );
}

function SubagentChat({ agent }: { agent: CommanderSubagent }) {
  const view = useRef<HTMLDivElement>(null);
  const attached = useRef(true);
  useLayoutEffect(() => {
    const node = view.current!;
    if (attached.current) node.scrollTop = node.scrollHeight;
  }, [agent.messages]);
  return (
    <section
      id="summary-chat"
      aria-label="Subagent chat"
      className="flex min-h-0 flex-1 flex-col border-t bg-background"
    >
      <header className="flex items-center justify-between gap-2 px-4 pt-4">
        <h3 className="truncate font-semibold" title={agent.id}>
          {agent.name || providerNames[agent.provider]} · Subagent chat
        </h3>
        <span className="shrink-0 text-muted-foreground">Read-only</span>
      </header>
      <div
        ref={view}
        tabIndex={0}
        aria-label="Subagent messages"
        className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-4 [overflow-anchor:none]"
        onScroll={(event) => {
          const node = event.currentTarget;
          attached.current = node.scrollHeight - node.clientHeight - node.scrollTop <= 24;
        }}
      >
        {!agent.messages.length && (
          <p className="text-muted-foreground">No messages reported for this subagent.</p>
        )}
        {agent.messages.map(({ role, text }, index) => (
          <article
            key={index}
            className={role === "user" ? "ml-auto w-fit max-w-[92%]" : undefined}
          >
            <h4
              className={cn(
                "mb-1.5 font-medium text-muted-foreground",
                role === "user" && "text-right",
              )}
            >
              {role === "user" ? "Main agent" : "Subagent"}
            </h4>
            <div
              className={cn(
                "whitespace-pre-wrap text-chat leading-[1.65] [overflow-wrap:anywhere]",
                role === "user" && "rounded-xl bg-muted px-3 py-2",
              )}
            >
              {text}
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

function agentKey(agent: CommanderSubagent) {
  return agent.provider + ":" + agent.id;
}

function Subagents({
  overview,
  chat,
  select,
}: {
  overview: CommanderTaskOverview;
  chat?: CommanderSubagent;
  select: (key?: string) => void;
}) {
  const { subagents, truncated } = overview;
  return (
    <section className={cn("flex flex-col gap-2 p-3", chat ? "max-h-[30%]" : "min-h-36")}>
      <h3 className="flex gap-2 px-1 font-semibold">
        Subagents
        {subagents.length > 0 && (
          <span className="text-muted-foreground">
            {subagents.length}
            {truncated && "+"}
          </span>
        )}
      </h3>
      {!subagents.length && !truncated && (
        <p className="px-1 text-muted-foreground">No subagents reported.</p>
      )}
      <div id="summary-agents" className="overflow-y-auto">
        {subagents.map((agent) => (
          <Button
            key={agentKey(agent)}
            className="h-auto w-full justify-start gap-2 px-1 py-1.5 text-left aria-pressed:bg-accent"
            variant="ghost"
            title={agent.id}
            aria-pressed={agent === chat}
            onClick={() => select(agent === chat ? undefined : agentKey(agent))}
          >
            <IconRobot className="size-4 text-muted-foreground" />
            <span className="min-w-0">
              <span className="block truncate">
                {agent.name ??
                  agent.messages.find((message) => message.role === "user")?.text ??
                  agent.id}
              </span>
              <span className="block font-normal text-muted-foreground">
                {providerNames[agent.provider]} · {agent.state}
              </span>
            </span>
          </Button>
        ))}
      </div>
      {truncated && <p className="px-1 text-muted-foreground">Showing partial subagent history.</p>}
    </section>
  );
}

export const TaskSummary = memo(function TaskSummary({ current }: { current: Snapshot }) {
  const [overview, setOverview] = useState<CommanderTaskOverview>();
  const [selected, setSelected] = useState<string>();
  const chat = overview?.subagents.find((agent) => agentKey(agent) === selected);
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    let active = true;
    let pending = false;
    let queued = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const taskId = current.task.id;
    function schedule() {
      if (pending) queued = true;
      else timer ??= setTimeout(load, 1500);
    }
    async function load() {
      timer = undefined;
      pending = true;
      queued = false;
      setStatus("loading");
      try {
        const result = await dispatch({ type: "tasks.overview", taskId });
        if (!active) return;
        if (!("overview" in result)) throw Error("Summary unavailable");
        setOverview(result.overview);
        setStatus("ready");
      } catch {
        if (active) setStatus("error");
      } finally {
        pending = false;
        if (active && queued) schedule();
      }
    }
    void load();
    const remove = window.commander.onEvent((event) => {
      if (event.type === "turn.subagent" && event.taskId === taskId) schedule();
    });
    return () => {
      active = false;
      clearTimeout(timer);
      remove();
    };
  }, [current, refresh]);
  return (
    <aside
      id="task-summary"
      aria-label="Thread summary"
      className={cn(
        "flex shrink-0 flex-col border-l bg-sidebar text-ui-sm",
        chat ? "w-[clamp(17rem,29vw,30rem)]" : "w-[clamp(14rem,21vw,22rem)]",
      )}
      onKeyDown={(event) => {
        if (chat && event.key === "Escape") setSelected(undefined);
      }}
    >
      <header className="window-controls-safe-area-start window-controls-safe-area-end flex h-10 shrink-0 items-center justify-between border-b bg-background">
        {chat ? (
          <Button variant="ghost" className="-ml-2" onClick={() => setSelected(undefined)}>
            <IconArrowLeft /> Back to summary
          </Button>
        ) : (
          <h2 className="text-ui font-semibold">Summary</h2>
        )}
        <Hint label="Refresh summary">
          <Button
            id="refresh-summary"
            variant="ghost"
            size="icon"
            aria-label="Refresh summary"
            disabled={status === "loading"}
            onClick={() => setRefresh((v) => v + 1)}
          >
            {status === "loading" ? <ActivityMark /> : <IconRefresh />}
          </Button>
        </Hint>
      </header>
      {status === "error" && (
        <p role="alert" className="px-4 pt-3 text-destructive">
          Could not refresh the summary.
        </p>
      )}
      {overview && (
        <>
          {!chat && <Changes taskId={current.task.id} git={overview.git} />}
          <Subagents overview={overview} chat={chat} select={setSelected} />
          <MessageDetails current={current} />
          {chat && <SubagentChat key={selected} agent={chat} />}
        </>
      )}
    </aside>
  );
});
