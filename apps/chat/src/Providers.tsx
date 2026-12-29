import { compactQuota, modelWindows, quotaLabel, ringColor } from "./quotaDisplay.ts";
import { ActivityMark } from "./ActivityMark.tsx";
import { useEffect, useState } from "react";
import {
  IconArchive,
  IconRefresh,
  IconSettings,
  IconSun,
  IconMoon,
  IconAdjustments,
} from "@tabler/icons-react";
import { dispatch, providerIds, providerNames, type Workspace } from "./types.ts";
import type {
  CommanderProvider,
  CommanderProviderUsage,
  CommanderTask,
} from "../../../packages/contracts/src/commander.ts";
import {
  quotaCountdown,
  recordedTokenText,
  remainingQuota,
  sidebarQuota,
} from "../../../packages/shared/src/usageDisplay.ts";
import { Button, Hint, Input, Modal, Select, cn } from "./components/ui/controls.tsx";

export function Countdown({ reset }: { reset: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <small className="text-[11px] text-muted-foreground" title={new Date(reset).toLocaleString()}>
      {quotaCountdown(reset, now)}
    </small>
  );
}
function QuotaRing({ percent, label }: { percent: number; label?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={(label ? "size-8 " : "size-4 ") + ringColor(percent)}
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      aria-hidden={!label}
      role={label ? "meter" : undefined}
      aria-label={label}
      aria-valuenow={label ? percent : undefined}
      aria-valuemin={label ? 0 : undefined}
      aria-valuemax={label ? 100 : undefined}
    >
      <circle cx="12" cy="12" r="9" opacity="0.15" />
      <circle
        cx="12"
        cy="12"
        r="9"
        pathLength="100"
        strokeDasharray={percent + " 100"}
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}

export function Quota({ usage }: { usage?: CommanderProviderUsage }) {
  const q = usage?.windows[0];
  return (
    <span className="flex items-center gap-2 text-[11px] leading-4 text-muted-foreground">
      {q ? (
        <>
          {q.remainingPercent !== undefined && <QuotaRing percent={q.remainingPercent} />}
          <span>
            {remainingQuota(q)} · {q.label}
            {usage?.source !== "live" && " · " + usage?.source}
            {q.resetsAt && (
              <>
                <br />
                <Countdown reset={q.resetsAt} />
              </>
            )}
          </span>
        </>
      ) : (
        (usage?.message ?? "Quota unavailable")
      )}
    </span>
  );
}
function QuotaHint({
  usage,
  windows,
}: {
  usage: CommanderProviderUsage;
  windows: CommanderProviderUsage["windows"];
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const age = Math.max(0, Math.floor((now - Date.parse(usage.observedAt)) / 1000));
  const elapsed =
    age < 60 ? age + "s" : age < 3600 ? Math.floor(age / 60) + "m" : Math.floor(age / 3600) + "h";
  return (
    <div role="tooltip" className="grid gap-1 tabular-nums">
      <strong>{providerNames[usage.provider]}</strong>
      {windows.map((w, i) => (
        <div key={i} className="flex items-center justify-between gap-4">
          <span className="truncate">{quotaLabel(w.label)}</span>
          <span className="shrink-0">
            {compactQuota(w)}
            {w.resetsAt && " · " + quotaCountdown(w.resetsAt, now)}
          </span>
        </div>
      ))}
      <span className="text-muted-foreground">
        Updated {elapsed} ago{usage.source === "stale" && " · stale"}
      </span>
    </div>
  );
}
function Usage({
  app,
  provider,
  close,
}: {
  app: Workspace;
  provider: CommanderProvider;
  close: () => void;
}) {
  const data = app.usage.get(provider);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const load = app.loadUsage;
  useEffect(() => {
    void load(provider)
      .catch((e) => setError(String(e)))
      .finally(() => setPending(false));
  }, [provider, load]);
  return (
    <Modal id="usage-dialog" title={providerNames[provider] + " quota"} open onClose={close}>
      <p role="status" id="usage-status" className="text-xs text-muted-foreground">
        {pending ? (
          <>
            <ActivityMark /> Checking usage…
          </>
        ) : (
          error ||
          [data?.message, data?.source, data && new Date(data.observedAt).toLocaleString()]
            .filter(Boolean)
            .join(" · ")
        )}
      </p>
      {data && !pending && (
        <div id="usage-result" className="my-4 grid max-h-[58vh] gap-4 overflow-auto">
          {data.windows.map((q, i) => (
            <div key={i} className="flex items-center gap-3">
              {q.remainingPercent !== undefined && (
                <QuotaRing
                  label={quotaLabel(q.label) + " remaining"}
                  percent={q.remainingPercent}
                />
              )}
              <div className="grid min-w-0 flex-1">
                <span>{quotaLabel(q.label)}</span>
                {q.resetsAt && <Countdown reset={q.resetsAt} />}
              </div>
              <span className="font-medium tabular-nums">{remainingQuota(q)}</span>
            </div>
          ))}
          <p className="text-xs text-muted-foreground">{recordedTokenText(data.recordedTotals)}</p>
        </div>
      )}
      <footer className="mt-4 flex justify-end gap-2">
        <Button
          id="refresh-usage"
          disabled={pending}
          onClick={() => {
            setPending(true);
            setError("");
            void load(provider, true)
              .catch((e) => setError(String(e)))
              .finally(() => setPending(false));
          }}
        >
          Refresh
        </Button>
        <Button variant="default" onClick={close}>
          Close
        </Button>
      </footer>
    </Modal>
  );
}
function ArchivedThreads({
  app,
  openTask,
  unarchiveTask,
}: {
  app: Workspace;
  openTask: (taskId: string) => void;
  unarchiveTask: (taskId: string) => void;
}) {
  const [tasks, setTasks] = useState<readonly CommanderTask[]>([]);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    setPending(true);
    setError("");
    void Promise.all(
      app.projects.map((project) =>
        dispatch({ type: "tasks.list", projectId: project.id, archived: true }),
      ),
    )
      .then((results) => {
        const archived = results
          .flatMap((result) => {
            if (!("tasks" in result)) throw new Error("Could not load archived threads.");
            return result.tasks;
          })
          .toSorted((left, right) => (right.archivedAt ?? "").localeCompare(left.archivedAt ?? ""));
        if (current) setTasks(archived);
      })
      .catch((cause) => {
        if (current) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (current) setPending(false);
      });
    return () => {
      current = false;
    };
  }, [app.projects]);

  return (
    <section
      id="archived-settings-view"
      aria-label="Archived threads"
      className="flex min-h-[320px] min-w-0 flex-col gap-4"
    >
      <header>
        <h2 className="font-semibold">Archived threads</h2>
        <p className="text-xs text-muted-foreground">Chats archived across your projects.</p>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {pending ? (
          <div className="grid min-h-24 place-items-center">
            <ActivityMark />
          </div>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : tasks.length ? (
          <ul className="grid gap-2">
            {tasks.map((task) => (
              <li key={task.id} className="flex items-center gap-3 rounded-lg border p-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{task.title}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {app.projects.find((project) => project.id === task.projectId)?.name ??
                      "Project"}
                  </p>
                </div>
                <Button variant="ghost" disabled={app.busy} onClick={() => openTask(task.id)}>
                  Open
                </Button>
                <Button
                  variant="outline"
                  disabled={app.busy}
                  onClick={() => unarchiveTask(task.id)}
                >
                  Unarchive
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No archived threads.</p>
        )}
      </div>
    </section>
  );
}
export function Providers({
  app,
  dark,
  toggleTheme,
}: {
  app: Workspace;
  dark: boolean;
  toggleTheme: () => void;
}) {
  const [view, setView] = useState<CommanderProvider | null>(null);
  const [config, setConfig] = useState(false);
  const [section, setSection] = useState<"general" | "providers" | "archived">("providers");
  const status = app.providers.get(app.route.provider);
  const label = !status
    ? "Checking installation…"
    : !status.installed
      ? "Not detected"
      : status.authentication === "authenticated"
        ? "Installed · signed in"
        : status.authentication === "unauthenticated"
          ? "Installed · sign in required"
          : "Installed · authentication " + status.authentication;
  return (
    <section className="grid gap-1.5 border-t px-1 pt-2">
      <Hint label="Settings">
        <Button
          id="configure-provider"
          aria-label="Settings"
          className="w-full justify-start gap-2 px-1 text-xs font-medium"
          disabled={app.busy}
          onClick={() => {
            setSection("providers");
            setConfig(true);
          }}
          variant="ghost"
        >
          <IconSettings className="size-4" />
          Settings
        </Button>
      </Hint>
      <div id="usage-overview">
        {providerIds.map((id) => {
          const usage = app.usage.get(id);
          const info = app.providers.get(id);
          const available =
            !info ||
            (info.installed &&
              info.capabilities.usage &&
              info.authentication !== "unauthenticated");
          const windows =
            available && usage
              ? modelWindows(usage, id === app.route.provider ? app.route.model : "")
              : [];
          const quota = sidebarQuota(windows);
          const fallback = !info
            ? "Checking…"
            : !info.installed
              ? "Unavailable"
              : info.authentication === "unauthenticated"
                ? "Sign in"
                : !info.capabilities.usage || usage
                  ? "Quota unavailable"
                  : "Checking…";
          return (
            <Hint
              key={id}
              label={usage && quota ? <QuotaHint usage={usage} windows={windows} /> : fallback}
              popupClassName="w-64 rounded-md border bg-card px-3 py-2 text-[11px] text-foreground shadow-lg"
            >
              <Button
                variant="ghost"
                size="xs"
                className="w-full justify-start gap-2 px-1 text-xs font-normal"
                onClick={() => setView(id)}
              >
                {providerNames[id]}
                <span className="ml-auto flex min-w-0 items-center gap-2 text-[11px] tabular-nums text-muted-foreground">
                  {quota ? (
                    <>
                      <span className="truncate">
                        {compactQuota(quota)}
                        {usage?.source === "stale" && <span className="opacity-75"> · stale</span>}
                      </span>
                      {quota.remainingPercent !== undefined && (
                        <QuotaRing percent={quota.remainingPercent} />
                      )}
                    </>
                  ) : (
                    fallback
                  )}
                </span>
              </Button>
            </Hint>
          );
        })}
      </div>
      {view && <Usage app={app} provider={view} close={() => setView(null)} />}
      <Modal
        id="provider-dialog"
        title="Settings"
        open={config}
        onClose={() => setConfig(false)}
        className="w-[720px] p-0"
        headerClassName="mb-0 min-h-11 border-b px-5 py-2.5"
      >
        <div className="grid min-h-[360px] grid-cols-[180px_minmax(0,1fr)]">
          <nav aria-label="Settings sections" className="border-r bg-muted/30 p-3">
            <p className="mb-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Settings
            </p>
            <Button
              id="config-general"
              variant="ghost"
              className={cn(
                "mb-1 w-full justify-start gap-2",
                section === "general" && "bg-accent text-foreground",
              )}
              onClick={() => setSection("general")}
            >
              <IconAdjustments className="size-4" /> General
            </Button>
            <Button
              id="config-providers"
              variant="ghost"
              className={cn(
                "w-full justify-start gap-2",
                section === "providers" && "bg-accent text-foreground",
              )}
              onClick={() => setSection("providers")}
            >
              <IconSettings className="size-4" /> Providers
            </Button>
            <Button
              id="config-archived"
              variant="ghost"
              className={cn(
                "w-full justify-start gap-2",
                section === "archived" && "bg-accent text-foreground",
              )}
              onClick={() => setSection("archived")}
            >
              <IconArchive className="size-4" /> Archived threads
            </Button>
          </nav>
          <div className="min-w-0 p-5">
            {section === "general" ? (
              <div className="grid gap-4">
                <div>
                  <h2 className="font-semibold">General</h2>
                  <p className="text-xs text-muted-foreground">Customize Commander’s appearance.</p>
                </div>
                <div className="flex items-center justify-between rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-medium">Appearance</p>
                    <p className="text-xs text-muted-foreground">Choose Commander’s color theme.</p>
                  </div>
                  <Button
                    id="theme-toggle"
                    variant="outline"
                    onClick={toggleTheme}
                    aria-label={dark ? "Switch to light theme" : "Switch to dark theme"}
                  >
                    {dark ? (
                      <IconSun className="mr-2 size-4" />
                    ) : (
                      <IconMoon className="mr-2 size-4" />
                    )}
                    {dark ? "Light" : "Dark"}
                  </Button>
                </div>
              </div>
            ) : section === "archived" ? (
              <ArchivedThreads
                app={app}
                openTask={(taskId) => {
                  void app
                    .openArchivedTask(taskId)
                    .then((opened) => {
                      if (opened) setConfig(false);
                    })
                    .catch((error) => app.notify(String(error)));
                }}
                unarchiveTask={(taskId) => {
                  void (async () => {
                    await app.run({ type: "tasks.archive", taskId, archived: false });
                    setConfig(false);
                  })().catch((error) => app.notify(String(error)));
                }}
              />
            ) : (
              <>
                <div className="mb-3">
                  <h2 className="font-semibold">Providers</h2>
                  <p className="text-xs text-muted-foreground">
                    Configure the active provider and its CLI.
                  </p>
                </div>
                <div className="mb-3 flex items-center gap-2">
                  <Hint label="Check installation">
                    <Button
                      size="icon"
                      variant="ghost"
                      id="refresh-provider"
                      disabled={app.busy}
                      aria-label="Refresh provider"
                      onClick={() =>
                        void app
                          .run({ type: "providers.probe", provider: app.route.provider })
                          .catch((e) => app.notify(String(e)))
                      }
                    >
                      <IconRefresh />
                    </Button>
                  </Hint>
                  <Select
                    id="provider"
                    aria-label="Active provider"
                    disabled={app.busy}
                    value={app.route.provider}
                    onChange={(e) => app.setProvider(e.target.value as CommanderProvider)}
                  >
                    {providerIds.map((id) => (
                      <option key={id} value={id}>
                        {providerNames[id]}
                      </option>
                    ))}
                  </Select>
                  <Button
                    variant="ghost"
                    id="show-usage"
                    onClick={() => {
                      setConfig(false);
                      setView(app.route.provider);
                    }}
                  >
                    Usage
                  </Button>
                </div>
                <p id="provider-status" className="mb-3 text-[11px] text-muted-foreground">
                  {label}
                  {status?.version ? " · " + status.version : ""}
                </p>
                {status?.authentication === "unauthenticated" && (
                  <p className="text-xs">
                    Sign in through the {providerNames[app.route.provider]} CLI.
                  </p>
                )}
                <form
                  key={app.route.provider}
                  id="provider-form"
                  className="grid gap-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const executable = String(
                      new FormData(e.currentTarget).get("executable") ?? "",
                    ).trim();
                    void app
                      .run({
                        type: "providers.configure",
                        provider: app.route.provider,
                        executable: executable || null,
                      })
                      .then(() => setConfig(false))
                      .catch((e) => app.notify(String(e)));
                  }}
                >
                  <label className="grid gap-1">
                    Executable path
                    <Input
                      id="provider-executable-input"
                      name="executable"
                      maxLength={4096}
                      placeholder="Use the default CLI"
                    />
                  </label>
                  {app.error && <p role="alert">{app.error}</p>}
                  <Button
                    className="justify-self-end"
                    type="submit"
                    variant="default"
                    disabled={app.busy}
                  >
                    Save and check
                  </Button>
                </form>
              </>
            )}
          </div>
        </div>
      </Modal>
    </section>
  );
}
