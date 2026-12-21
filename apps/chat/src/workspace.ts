import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type {
  CommanderCommand,
  CommanderEvent,
  CommanderMessage,
  CommanderProvider,
  CommanderProviderStatus,
  CommanderProviderUsage,
  CommanderTask,
  CommanderValue,
} from "../../../packages/contracts/src/commander.ts";
import { chatTokenSummary } from "../../../packages/shared/src/usageDisplay.ts";
import { dispatch, providerIds, type Snapshot, type Workspace } from "./types.ts";

function saved(key: string) {
  return localStorage.getItem("commander." + key) ?? "";
}
async function snapshot(id: string): Promise<Snapshot> {
  const result = await dispatch({ type: "tasks.get", taskId: id });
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

type Selection = Pick<Workspace, "project" | "projects" | "tasks" | "current">;
const empty: Selection = { projects: [], project: null, tasks: [], current: null };
export function useWorkspace() {
  const [selection, setSelection] = useState(empty);
  const [archivedOnly, setArchivedOnlyState] = useState(false);
  const archivedOnlyRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, notify] = useState("");
  const version = useRef(0);
  const [provider, choose] = useState<CommanderProvider>(
    () => providerIds.find((id) => id === saved("provider")) ?? "codex",
  );
  const [model, setModel] = useState("");
  const [providers, setProviders] = useState(new Map<CommanderProvider, CommanderProviderStatus>());
  const [usage, setUsage] = useState(new Map<CommanderProvider, CommanderProviderUsage>());
  const requests = useRef(new Map<CommanderProvider, Promise<CommanderProviderUsage>>());
  const [active, setActive] = useState<CommanderCommand | null>(null);
  const [events, setEvents] = useState<CommanderEvent[]>([]);
  const request = useRef<string | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  const setProvider = useCallback((id: CommanderProvider) => {
    choose(id);
    setModel("");
    localStorage.setItem("commander.provider", id);
  }, []);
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
      setLoading(true);
      try {
        const value = await dispatch({ type: "projects.list" });
        if (!("projects" in value)) throw Error("Could not load projects");
        const projects = value.projects;
        const project = projects.find((p) => p.id === projectId) ?? projects[0] ?? null;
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
        const current = tasks.some((t) => t.id === taskId) ? await snapshot(taskId) : null;
        if (ticket !== version.current) return;
        setSelection({ projects, project, tasks, current });
        localStorage.setItem("commander.projectId", project?.id ?? "");
        localStorage.setItem("commander.taskId", current?.task.id ?? "");
        return current;
      } catch (e) {
        if (ticket === version.current) notify(String(e));
      } finally {
        if (ticket === version.current) setLoading(false);
      }
    },
    [],
  );
  useEffect(() => {
    void load(saved("projectId"), saved("taskId"));
    void refreshProviders().catch((e) => notify(String(e)));
    return window.commander.onEvent((event) => {
      if (
        event.requestId !== request.current ||
        event.type === "turn.text.delta" ||
        event.type === "turn.text.part"
      )
        return;
      if (event.type === "turn.finished") refreshUsage();
      setEvents((old) => [...old.slice(-99), event]);
    });
  }, [load, refreshProviders]);
  const refresh = async () => {
    await load(selection.project?.id ?? "", selection.current?.task.id ?? "");
  };
  const openArchivedTask = async (id: string) => {
    if (request.current) return false;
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
  async function run(command: CommanderCommand): Promise<CommanderValue> {
    if (request.current) throw Error("Wait for the current operation to finish.");
    const id = crypto.randomUUID();
    request.current = id;
    setRequestId(id);
    setActive(command);
    setEvents([]);
    notify("");
    try {
      const value = await dispatch(command, id);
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
        const thread = await load(
          value.task.projectId,
          value.task.id,
          archiveCommand ? false : undefined,
        );
        if (command.type === "workflows.implement" || command.type === "workflows.verify") {
          const last = thread?.turns.at(-1);
          if (last && last.provider !== "unknown") {
            setProvider(last.provider);
            setModel(last.model ?? "");
          }
        }
      } else if (command.type === "projects.update" || command.type === "projects.delete")
        await refresh();
      else if ("project" in value) await load(value.project.id, "");
      else await refresh();
      return value;
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
      await refresh();
      throw e;
    } finally {
      request.current = null;
      setRequestId(null);
      setActive(null);
      setEvents([]);
    }
  }
  function stop() {
    const id = request.current;
    if (!id) return;
    void window.commander
      .cancel(id)
      .then((accepted) => {
        if (!accepted && request.current === id) notify("The operation has already finished.");
      })
      .catch((e) => notify(String(e)));
  }
  const app: Workspace = {
    ...selection,
    archivedOnly,
    active,
    busy: !!active,
    events,
    error,
    notify,
    provider,
    setProvider,
    model,
    setModel,
    providers,
    refreshProviders,
    usage,
    loadUsage,
    run,
    stop,
    refresh,
    selectProject: async (id) => {
      if (!request.current) {
        notify("");
        archivedOnlyRef.current = false;
        setArchivedOnlyState(false);
        await load(id, "", false);
      }
    },
    selectTask: async (id) => {
      if (!request.current) {
        notify("");
        const task = selection.tasks.find((item) => item.id === id);
        await load(task?.projectId ?? selection.project?.id ?? "", id, archivedOnlyRef.current);
      }
    },
    openArchivedTask,
  };
  return { app, requestId, loading };
}
