import { createStream } from "./liveStream.ts";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type {
  CommanderApproval,
  CommanderApprovalAnswer,
  CommanderCommand,
  CommanderEvent,
  CommanderMessage,
  CommanderProvider,
  CommanderRoute,
  CommanderProviderStatus,
  CommanderProviderUsage,
  CommanderTask,
  CommanderValue,
} from "../../../packages/contracts/src/commander.ts";
import type { ProviderReasoningEffort } from "../../../packages/contracts/src/providerCli.ts";
import { chatTokenSummary } from "../../../packages/shared/src/usageDisplay.ts";
import { providerChoice, threadRoute, type ModelChoice, type TurnRoute } from "./route.ts";
import {
  dispatch,
  providerIds,
  type Snapshot,
  type StartThreadDisplay,
  type Workspace,
} from "./types.ts";

function saved(key: string) {
  return localStorage.getItem("commander." + key) ?? "";
}
function savedPicks() {
  try {
    const entries = JSON.parse(saved("picks") || "[]") as [string, ModelChoice][];
    return new Map(entries.filter(([, choice]) => providerIds.includes(choice.provider)));
  } catch {
    return new Map<string, ModelChoice>();
  }
}
async function snapshot(id: string): Promise<Snapshot> {
  let result = await dispatch({ type: "tasks.get", taskId: id });
  if ("workflow" in result && result.workflow && result.workflow.activeTaskId !== id) {
    id = result.workflow.activeTaskId;
    result = await dispatch({ type: "tasks.get", taskId: id });
  }
  if (!("task" in result)) throw Error("Thread unavailable");
  const messages: CommanderMessage[] = [];
  let afterOrdinal = 0;
  for (;;) {
    const page = await dispatch({ type: "history.get", taskId: id, afterOrdinal, limit: 500 });
    if (!("messages" in page) || !page.messages) throw Error("History unavailable");
    messages.push(...page.messages);
    if (!("nextAfterOrdinal" in page) || page.nextAfterOrdinal === null) break;
    if (page.nextAfterOrdinal <= afterOrdinal) throw Error("History pagination stalled");
    afterOrdinal = page.nextAfterOrdinal;
  }
  return {
    task: result.task,
    messages,
    turns: ("turns" in result ? result.turns : null) ?? [],
    workflow: ("workflow" in result ? result.workflow : null) ?? null,
    tokens: "tokenUsage" in result && result.tokenUsage ? chatTokenSummary(result.tokenUsage) : "",
    tokenUsage: "tokenUsage" in result ? (result.tokenUsage ?? null) : null,
  };
}

const setupPrompt = [
  "Set up pstack for this repository with the installed setup-pstack skill.",
  "Add only what is missing: an AGENTS.md with this repository's rules and verification commands,",
  "and a .agents/skills/verify-<app>/SKILL.md that drives the real app.",
  "Ask before choosing models. Report anything you could not write.",
].join(" ");

type Operation = {
  id: string;
  events: CommanderEvent[];
  command: CommanderCommand;
  origin: Snapshot | null;
  stream: ReturnType<typeof createStream> | null;
  turns: ReadonlyMap<string, TurnRoute>;
};
function canRunTogether(active: Operation[], task: CommanderTask) {
  return active.every(({ origin, command }) => {
    if (!origin || origin.task.id === task.id) return false;
    if (origin.task.projectId !== task.projectId || origin.task.worktreePath !== task.worktreePath)
      return true;
    return (
      command.type.startsWith("turns.") &&
      (task.permissionProfile === "read-only" || origin.task.permissionProfile === "read-only")
    );
  });
}
function streamsResponse(command: CommanderCommand) {
  switch (command.type) {
    case "turns.start":
    case "turns.resume":
    case "turns.handoff":
    case "turns.continue":
    case "workflows.implement":
    case "workflows.verify":
      return true;
    default:
      return false;
  }
}
type Selection = Pick<Workspace, "project" | "projects" | "tasks" | "current">;
const empty: Selection = { projects: [], project: null, tasks: [], current: null };
export function useWorkspace() {
  const [selection, setSelection] = useState(empty);
  const [archivedOnly, setArchivedOnlyState] = useState(false);
  const archivedOnlyRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, notify] = useState("");
  const version = useRef(0);
  const unreadLoaded = useRef(false);
  const openingTaskId = useRef<string | null>(null);
  const [savedProvider] = useState<CommanderProvider>(
    () => providerIds.find((id) => id === saved("provider")) ?? "codex",
  );
  // Picked and not yet sent, by thread. "" holds the choice for new threads.
  const [picks, setPicks] = useState<ReadonlyMap<string, ModelChoice>>(savedPicks);
  useEffect(() => {
    localStorage.setItem("commander.picks", JSON.stringify([...picks]));
  }, [picks]);
  const pick = useCallback((id: string, route: ModelChoice | null) => {
    setPicks((old) => {
      if (!route && !old.has(id)) return old;
      const next = new Map(old);
      if (route) next.set(id, route);
      else next.delete(id);
      return next;
    });
  }, []);
  const [providers, setProviders] = useState(new Map<CommanderProvider, CommanderProviderStatus>());
  const [usage, setUsage] = useState(new Map<CommanderProvider, CommanderProviderUsage>());
  const requests = useRef(new Map<CommanderProvider, Promise<CommanderProviderUsage>>());
  const [drafts] = useState(() => new Map<string, string>());
  const pending = useRef(new Map<string, Operation>());
  const [operations, setOperations] = useState<Operation[]>([]);
  const [unreadTasks, setUnreadTasks] = useState<ReadonlyMap<string, CommanderTask>>(new Map());
  const [approvals, setApprovals] = useState<readonly CommanderApproval[]>([]);
  const approvalsVersion = useRef(0);
  // A workflow can run its turn in a planner's hidden task, so those are read too.
  const openTasks = useRef<ReadonlySet<string>>(new Set());
  const loadApprovals = useCallback(async () => {
    const ticket = ++approvalsVersion.current;
    try {
      const lists = await Promise.all([
        dispatch({ type: "approvals.list" }),
        ...[...openTasks.current].map((taskId) => dispatch({ type: "approvals.list", taskId })),
      ]);
      if (ticket !== approvalsVersion.current) return;
      const all = lists.flatMap((value) => ("approvals" in value ? value.approvals : []));
      setApprovals([...new Map(all.map((item) => [item.id, item])).values()]);
    } catch (error) {
      if (ticket === approvalsVersion.current) notify(String(error));
    }
  }, []);
  useEffect(() => {
    const { task, workflow } = selection.current ?? {};
    openTasks.current = new Set([
      ...(task ? [task.id] : []),
      ...(workflow?.plans.map((plan) => plan.taskId) ?? []),
    ]);
    void loadApprovals();
  }, [loadApprovals, selection]);
  const refreshProviders = useCallback(async () => {
    const value = await dispatch({ type: "providers.list" });
    if ("providers" in value) setProviders(new Map(value.providers.map((p) => [p.provider, p])));
  }, []);
  useEffect(() => {
    let disposed = false;
    for (const provider of providerIds) {
      void dispatch({ type: "providers.usage", provider, cacheOnly: true })
        .then((value) => {
          if (disposed || !("usage" in value)) return;
          const reading = value.usage;
          if (
            !reading ||
            typeof reading !== "object" ||
            !("provider" in reading) ||
            reading.provider !== provider ||
            !reading.windows.length
          )
            return;
          setUsage((old) => (old.has(provider) ? old : new Map(old).set(provider, reading)));
        })
        .catch(() => {
          /* The regular check follows provider discovery. */
        });
    }
    return () => {
      disposed = true;
    };
  }, []);
  const loadUsage = useCallback((provider: CommanderProvider, refresh = false) => {
    const existing = requests.current.get(provider);
    if (existing && !refresh) return existing;
    const pending = dispatch({ type: "providers.usage", provider, refresh })
      .then((value) => {
        if (
          !("usage" in value) ||
          !value.usage ||
          typeof value.usage !== "object" ||
          !("provider" in value.usage) ||
          value.usage.provider !== provider
        )
          throw Error("Usage unavailable");
        const reading = value.usage;
        if (requests.current.get(provider) === pending)
          setUsage((old) => new Map(old).set(provider, reading));
        return reading;
      })
      .finally(() => {
        if (requests.current.get(provider) === pending) requests.current.delete(provider);
      });
    requests.current.set(provider, pending);
    return pending;
  }, []);
  const refreshUsage = useEffectEvent(() => {
    for (const [id, status] of providers) {
      if (
        !status.installed ||
        !status.capabilities.usage ||
        status.authentication === "unauthenticated"
      )
        continue;
      const previous = usage.get(id);
      if (
        previous?.source === "unavailable" &&
        Date.now() - Date.parse(previous.observedAt) < 60_000
      )
        continue;
      void loadUsage(id).catch(() => {
        if (requests.current.has(id)) return;
        setUsage((old) => {
          const previous = old.get(id);
          const reading: CommanderProviderUsage = previous?.windows.length
            ? {
                ...previous,
                source: "stale",
                message: "Refresh failed. Showing the last known quota.",
              }
            : {
                provider: id,
                supported: false,
                windows: [],
                recordedTotals: {},
                observedAt: new Date().toISOString(),
                source: "unavailable",
                message: "Usage unavailable",
              };
          return new Map(old).set(id, reading);
        });
      });
    }
  });
  useEffect(() => {
    refreshUsage();
    const timer = setInterval(refreshUsage, 60_000);
    window.addEventListener("focus", refreshUsage);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refreshUsage);
    };
  }, [providers]);
  useEffect(() => {
    const now = Date.now();
    let next = Infinity;
    for (const report of usage.values()) {
      for (const window of report.windows) {
        const reset = Date.parse(window.resetsAt ?? "");
        if (reset > now) next = Math.min(next, reset);
      }
    }
    // Longer waits are rescheduled by the regular cache checks.
    if (next - now > 2_147_483_000) return;
    const timer = setTimeout(refreshUsage, next - now + 100);
    return () => clearTimeout(timer);
  }, [usage]);
  const load = useCallback(
    async (projectId: string, taskId: string, archiveView = archivedOnlyRef.current) => {
      const ticket = ++version.current;
      openingTaskId.current = taskId || null;
      setLoading(true);
      try {
        const value = await dispatch({ type: "projects.list" });
        if (!("projects" in value)) throw Error("Could not load projects");
        const projects = value.projects;
        const project = projects.find((p) => p.id === projectId) ?? projects[0] ?? null;
        if (!unreadLoaded.current) {
          const unreadLists = await Promise.all(
            projects.map((item) =>
              dispatch({ type: "tasks.list", projectId: item.id, unreadOnly: true }),
            ),
          );
          if (ticket !== version.current) return;
          const persistedUnread = new Map(
            unreadLists.flatMap((result) =>
              "tasks" in result ? result.tasks.map((task) => [task.id, task] as const) : [],
            ),
          );
          setUnreadTasks((current) => new Map([...persistedUnread, ...current]));
          unreadLoaded.current = true;
        }
        let tasks: readonly CommanderTask[] = [];
        if (archiveView) {
          const lists = await Promise.all(
            projects.map((item) =>
              dispatch({ type: "tasks.list", projectId: item.id, archived: true }),
            ),
          );
          tasks = lists.flatMap((result) => ("tasks" in result ? result.tasks : []));
        } else if (project) {
          const result = await dispatch({
            type: "tasks.list",
            projectId: project.id,
            archived: archiveView,
          });
          if (!("tasks" in result)) throw Error("Could not load threads");
          tasks = result.tasks;
        }
        const origin = [...pending.current.values()].find(
          (op) => op.origin?.task.id === taskId,
        )?.origin;
        const current =
          origin?.task.id === taskId
            ? origin
            : tasks.some((t) => t.id === taskId)
              ? await snapshot(taskId)
              : null;
        if (ticket !== version.current) return;
        // Implementation can promote a different planner's task while this chat is streaming.
        for (const { origin: running } of pending.current.values()) {
          if (!running?.workflow) continue;
          const plans = running.workflow.plans;
          tasks = tasks.map((t) => (plans.some((p) => p.taskId === t.id) ? running.task : t));
        }
        setSelection({ projects, project, tasks, current });
        if (current?.task.id !== taskId) openingTaskId.current = null;
        if (current?.task.unread) {
          const taskId = current.task.id;
          void dispatch({ type: "tasks.update", taskId, unread: false })
            .then((value) => {
              if (!("task" in value)) return;
              setUnreadTasks((unread) => {
                if (!unread.has(taskId)) return unread;
                const next = new Map(unread);
                next.delete(taskId);
                return next;
              });
              setSelection((selected) => ({
                ...selected,
                tasks: selected.tasks.map((task) => (task.id === taskId ? value.task : task)),
                current:
                  selected.current?.task.id === taskId
                    ? { ...selected.current, task: value.task }
                    : selected.current,
              }));
            })
            .catch((error) => notify(String(error)));
        }
        localStorage.setItem("commander.projectId", project?.id ?? "");
        localStorage.setItem("commander.taskId", current?.task.id ?? "");
        return current;
      } catch (e) {
        if (ticket === version.current) {
          openingTaskId.current = null;
          notify(String(e));
        }
      } finally {
        if (ticket === version.current) setLoading(false);
      }
    },
    [],
  );
  useEffect(() => {
    if (openingTaskId.current === selection.current?.task.id) openingTaskId.current = null;
  }, [selection]);
  const onCommanderEvent = useEffectEvent((event: CommanderEvent) => {
    // Another client's turn can wait for an answer here too.
    if (
      event.type === "turn.approval" ||
      event.type === "turn.finished" ||
      event.type === "turn.recovered"
    )
      void loadApprovals();
    const request = pending.current.get(event.requestId);
    if (!request) return;
    if (event.type === "turn.text.delta" || event.type === "turn.text.part") {
      request.stream?.append(event);
      return;
    }
    if (event.type === "turn.finished") {
      refreshUsage();
      if (
        event.outcome === "completed" &&
        event.taskId !== selection.current?.task.id &&
        event.taskId !== openingTaskId.current
      ) {
        void dispatch({ type: "tasks.update", taskId: event.taskId, unread: true })
          .then(async (value) => {
            if (!("task" in value)) return;
            if (
              selection.current?.task.id === event.taskId ||
              openingTaskId.current === event.taskId
            ) {
              await dispatch({ type: "tasks.update", taskId: event.taskId, unread: false });
              setUnreadTasks((tasks) => {
                if (!tasks.has(event.taskId)) return tasks;
                const next = new Map(tasks);
                next.delete(event.taskId);
                return next;
              });
              return;
            }
            setUnreadTasks((tasks) => new Map(tasks).set(event.taskId, value.task));
          })
          .catch((error) => notify(String(error)));
      }
    }
    let turns = request.turns;
    if (event.type === "turn.prepared") {
      const { command } = request;
      turns = new Map(turns).set(event.turnId, {
        provider: event.provider,
        model: event.model,
        reasoningEffort: "reasoningEffort" in command ? command.reasoningEffort : undefined,
      });
    } else if (event.type === "turn.route") {
      const turn = turns.get(event.turnId);
      if (turn)
        turns = new Map(turns).set(event.turnId, {
          ...turn,
          used: {
            model: event.model ?? null,
            reasoningEffort: event.reasoningEffort ?? null,
          },
        });
    }
    pending.current.set(request.id, {
      ...request,
      turns,
      events: [...request.events.slice(-99), event],
    });
    setOperations([...pending.current.values()]);
  });
  useEffect(() => {
    void load(saved("projectId"), saved("taskId"));
    void refreshProviders().catch((e) => notify(String(e)));
    return window.commander.onEvent(onCommanderEvent);
  }, [load, refreshProviders]);
  const refresh = async () => {
    // A multi-step command may have opened another thread since this render.
    await load(saved("projectId"), saved("taskId"));
  };
  const openArchivedTask = async (id: string) => {
    if (pending.current.size) return false;
    const previous = selection;
    notify("");
    archivedOnlyRef.current = true;
    setArchivedOnlyState(true);
    const current = await load(selection.project?.id ?? "", id, true);
    if (current) return true;
    archivedOnlyRef.current = false;
    setArchivedOnlyState(false);
    setSelection(previous);
    localStorage.setItem("commander.projectId", previous.project?.id ?? "");
    localStorage.setItem("commander.taskId", previous.current?.task.id ?? "");
    return false;
  };
  async function run(command: CommanderCommand, from?: Snapshot): Promise<CommanderValue> {
    const active = [...pending.current.values()];
    const creating = command.type === "tasks.create" || command.type === "tasks.worktree.create";
    const canJoin = creating
      ? active.every((op) => op.origin)
      : command.type.startsWith("turns.") &&
        streamsResponse(command) &&
        (from ?? selection.current) &&
        canRunTogether(active, (from ?? selection.current)!.task);
    if (active.length && !canJoin)
      throw Error("Wait for the current operation to finish.", { cause: "PROJECT_BUSY" });
    const id = crypto.randomUUID();
    const stream = streamsResponse(command) ? createStream() : null;
    const origin =
      from ?? (stream || command.type === "workflows.synthesize" ? selection.current : null);
    pending.current.set(id, { id, command, origin, stream, events: [], turns: new Map() });
    setOperations([...pending.current.values()]);
    notify("");
    try {
      const value = await dispatch(command, id);
      if (command.type.startsWith("turns.") && "turn" in value) {
        const { provider: id, model, reasoningEffort } = value.turn;
        setProviders((old) => {
          const status = id === "unknown" ? undefined : old.get(id);
          return status
            ? new Map(old).set(status.provider, {
                ...status,
                lastRoute: { model, reasoningEffort: reasoningEffort ?? null },
              })
            : old;
        });
      }
      if (origin) return value;
      if (command.type.startsWith("providers.")) {
        if ("provider" in value) {
          requests.current.delete(value.provider.provider);
          setUsage((old) => {
            const next = new Map(old);
            next.delete(value.provider.provider);
            return next;
          });
        }
        await refreshProviders();
      } else if ("task" in value) {
        const archiveCommand = command.type === "tasks.archive";
        if (archiveCommand) {
          archivedOnlyRef.current = false;
          setArchivedOnlyState(false);
        }
        // Archiving another thread must not move the reader off the open one.
        const keep = archiveCommand && command.archived ? selection.current?.task : undefined;
        if (archiveCommand && command.archived)
          setUnreadTasks((unread) => {
            const next = new Map(unread);
            next.delete(value.task.id);
            return next;
          });
        await load(
          keep?.projectId ?? value.task.projectId,
          keep?.id ?? value.task.id,
          archiveCommand ? false : undefined,
        );
      } else if (command.type === "projects.update" || command.type === "projects.delete")
        await refresh();
      else if ("project" in value) await load(value.project.id, "");
      else await refresh();
      return value;
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
      if (!origin) await refresh();
      throw e;
    } finally {
      if (origin) {
        try {
          const thread = await snapshot(origin.task.id);
          const originId = origin.task.id;
          // Only turns.* sends the composer's route. Its recorded turn now holds what was picked.
          // A failed refresh keeps the pick.
          const sent = pending.current.get(id)?.turns;
          if (command.type.startsWith("turns.") && thread.turns.some((turn) => sent?.has(turn.id)))
            pick(originId, null);
          if (originId !== thread.task.id && saved("taskId") === originId) {
            localStorage.setItem("commander.taskId", thread.task.id);
          }
          setSelection((selected) => ({
            ...selected,
            tasks: selected.tasks.map((task) => (task.id === originId ? thread.task : task)),
            current: selected.current?.task.id === originId ? thread : selected.current,
          }));
        } catch (error) {
          notify(String(error));
        }
      }
      pending.current.delete(id);
      setOperations([...pending.current.values()]);
    }
  }
  /** Creates a thread, workspace-write by default, and sends its first turn without planning. */
  async function startThread(
    task: Omit<Extract<CommanderCommand, { type: "tasks.create" }>, "type">,
    route: CommanderRoute & { reasoningEffort?: ProviderReasoningEffort },
    prompt: string,
    worktree = false,
    display?: StartThreadDisplay,
  ) {
    const created = await run({
      type: "tasks.create",
      permissionProfile: "workspace-write",
      ...task,
    });
    if (!("task" in created)) return;
    let taskId = created.task.id;
    try {
      if (worktree) {
        const isolated = await run({ type: "tasks.worktree.create", taskId });
        if ("task" in isolated) taskId = isolated.task.id;
      }
      // Kept if the turn is never recorded, so the thread still shows what was chosen.
      pick(taskId, {
        provider: route.provider,
        model: route.model ?? "",
        reasoningEffort: route.reasoningEffort ?? "",
      });
      await run(
        {
          type: "turns.start",
          taskId,
          ...route,
          prompt,
          ...(display?.displayPrompt !== undefined ? { displayPrompt: display.displayPrompt } : {}),
          ...(display?.githubIssue ? { githubIssue: display.githubIssue } : {}),
        },
        await snapshot(taskId),
      );
    } catch (error) {
      // Keep the text only when no turn was recorded, so nothing is offered for resending.
      if (!(await snapshot(taskId)).turns.length) {
        drafts.set(taskId, display?.displayPrompt ?? prompt);
        if (saved("taskId") === taskId) {
          // Reopen the thread so its composer picks up the draft.
          setSelection((selected) => ({ ...selected, current: null }));
          await load(created.task.projectId, taskId);
        }
      }
      throw error;
    }
  }
  /** Starts a visible, stoppable thread that sets pstack up in a new project's repository. */
  async function setupPstack(projectId: string) {
    // Ask now: the startup list may still be loading or predate the install.
    const list = await dispatch({ type: "providers.list" });
    if (!("providers" in list)) return;
    const installed = (id: CommanderProvider) =>
      list.providers.some((p) => p.provider === id && p.installed && p.pstack?.installed);
    const chosen = picks.get("")?.provider ?? savedProvider;
    const route = installed(chosen) ? chosen : providerIds.find(installed);
    if (!route)
      throw Error("Install pstack for a provider, then turn Set up pstack off and on again.");
    await startThread({ projectId, title: "Set up pstack" }, { provider: route }, setupPrompt);
  }
  async function answerApproval(approvalId: string, answer: CommanderApprovalAnswer) {
    // Not run(): the turn that asked is still the active operation.
    try {
      await dispatch({ type: "approvals.answer", approvalId, answer });
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error));
    }
    await loadApprovals();
  }
  function stop() {
    const id = operation?.id;
    if (!id || !pending.current.has(id)) return;
    void window.commander
      .cancel(id)
      .then((accepted) => {
        if (!accepted && pending.current.has(id)) notify("The operation has already finished.");
      })
      .catch((e) => notify(String(e)));
  }
  const operation =
    operations.find((op) => op.origin && op.origin.task.id === selection.current?.task.id) ??
    operations.find((op) => !op.origin);
  const runningTasks = new Map<string, CommanderTask>();
  for (const { origin } of operations) {
    if (origin) runningTasks.set(origin.task.id, origin.task);
  }
  // A workflow can run its turn in a planner's hidden task. Show the request in its open thread.
  const threads = [selection.current, ...operations.map((op) => op.origin)];
  const threadOf = (id: string) =>
    threads.find((thread) => thread?.workflow?.plans.some((plan) => plan.taskId === id))?.task.id ??
    id;
  const liveTurns = operation?.turns ?? new Map<string, TurnRoute>();
  // While a turn is sent, the thread shows that turn. Until it is prepared, the command says it.
  const command = operation && streamsResponse(operation.command) ? operation.command : null;
  const running =
    [...liveTurns.values()].at(-1) ??
    (command && "provider" in command && command.provider
      ? {
          provider: command.provider,
          model: ("model" in command && command.model) || null,
          reasoningEffort: "reasoningEffort" in command ? command.reasoningEffort : undefined,
        }
      : undefined);
  const openId = selection.current?.task.id ?? "";
  const newChoice = picks.get("") ?? providerChoice(savedProvider, providers.get(savedProvider));
  const route = threadRoute(
    openId ? running : undefined,
    picks.get(openId),
    selection.current?.turns.at(-1),
    newChoice,
  );
  // A pick belongs to the open thread and starts new ones. Other threads keep their own.
  const setRoute = (next: ModelChoice) => {
    pick(openId, next);
    pick("", next);
    localStorage.setItem("commander.provider", next.provider);
  };
  const app: Workspace = {
    ...selection,
    archivedOnly,
    active: operation?.command ?? null,
    stream: operation?.stream ?? null,
    runningTasks,
    unreadTasks,
    drafts,
    canSend: !!selection.current && canRunTogether(operations, selection.current.task),
    navigationLocked: operations.some((op) => !op.origin),
    busy: operations.length > 0,
    events: operation?.events ?? [],
    error,
    notify,
    route,
    setRoute,
    setProvider: (id) =>
      setRoute(
        selection.current?.turns.length
          ? { provider: id, model: "", reasoningEffort: "" }
          : providerChoice(id, providers.get(id)),
      ),
    liveTurns,
    providers,
    refreshProviders,
    usage,
    loadUsage,
    run,
    setupPstack,
    startThread,
    stop,
    approvals: approvals.map((item) => Object.assign({}, item, { taskId: threadOf(item.taskId) })),
    answerApproval,
    refresh,
    selectProject: async (id) => {
      if (!app.navigationLocked) {
        notify("");
        archivedOnlyRef.current = false;
        setArchivedOnlyState(false);
        await load(id, "", false);
      }
    },
    selectTask: async (id) => {
      if (!app.navigationLocked) {
        notify("");
        const task =
          runningTasks.get(id) ??
          unreadTasks.get(id) ??
          selection.tasks.find((item) => item.id === id);
        await load(task?.projectId ?? selection.project?.id ?? "", id, archivedOnlyRef.current);
      }
    },
    openArchivedTask,
  };
  return { app, loading };
}
