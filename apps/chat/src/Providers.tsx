import { compactQuota, modelWindows, quotaLabel, ringColor } from "./quotaDisplay.ts";
import { ActivityMark } from "./ActivityMark.tsx";
import { useEffect, useState } from "react";
import { IconRefresh, IconSettings } from "@tabler/icons-react";
import { providerIds, providerNames, type Workspace } from "./types.ts";
import type {
  CommanderProvider,
  CommanderProviderUsage,
} from "../../../packages/contracts/src/commander.ts";
import {
  quotaCountdown,
  recordedTokenText,
  remainingQuota,
  sidebarQuota,
} from "../../../packages/shared/src/usageDisplay.ts";
import { Button, Hint, Input, Modal, Select } from "./components/ui/controls.tsx";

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
    <div role="tooltip" className="grid gap-1 py-1 tabular-nums">
      <strong>{providerNames[usage.provider]}</strong>
      {windows.map((w, i) => (
        <div key={i} className="flex items-center justify-between gap-4">
          <span>{quotaLabel(w.label)}</span>
          <span>
            {compactQuota(w)}
            {w.resetsAt && " · " + quotaCountdown(w.resetsAt, now)}
          </span>
        </div>
      ))}
      <span className="opacity-75">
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
export function Providers({ app }: { app: Workspace }) {
  const [view, setView] = useState<CommanderProvider | null>(null);
  const [config, setConfig] = useState(false);
  const status = app.providers.get(app.provider);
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
      <div className="flex items-center justify-between pl-1 text-xs font-medium text-muted-foreground">
        Providers
        <Hint label="Configure providers">
          <Button
            size="icon"
            variant="ghost"
            id="configure-provider"
            aria-label="Configure providers"
            disabled={app.busy}
            onClick={() => setConfig(true)}
          >
            <IconSettings />
          </Button>
        </Hint>
      </div>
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
            available && usage ? modelWindows(usage, id === app.provider ? app.model : "") : [];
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
        title={"Configure " + providerNames[app.provider]}
        open={config}
        onClose={() => setConfig(false)}
      >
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
                  .run({ type: "providers.probe", provider: app.provider })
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
            value={app.provider}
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
              setView(app.provider);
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
          <p className="text-xs">Sign in through the {providerNames[app.provider]} CLI.</p>
        )}
        <form
          key={app.provider}
          id="provider-form"
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const executable = String(new FormData(e.currentTarget).get("executable") ?? "").trim();
            void app
              .run({
                type: "providers.configure",
                provider: app.provider,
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
          <Button className="justify-self-end" type="submit" variant="default" disabled={app.busy}>
            Save and check
          </Button>
        </form>
      </Modal>
    </section>
  );
}
