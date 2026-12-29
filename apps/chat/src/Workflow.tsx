import { useEffect, useState } from "react";
import { IconColumns3, IconSparkles } from "@tabler/icons-react";
import type {
  CommanderCommand,
  CommanderPlan,
  CommanderProvider,
  CommanderRoute,
} from "../../../packages/contracts/src/commander.ts";
import { Button, Checkbox, Input, Select, cn } from "./components/ui/controls.tsx";
import { providerIds, providerNames, type Workspace } from "./types.ts";
import { Plans, usable } from "./Plans.tsx";
import { Quota } from "./Providers.tsx";
import { Review } from "./Review.tsx";
import { recoveryTarget } from "./Recovery.tsx";

function Route({
  app,
  id,
  value,
  change,
}: {
  app: Workspace;
  id: string;
  value: CommanderRoute;
  change: (v: CommanderRoute) => void;
}) {
  return (
    <>
      <Select
        id={"workflow-" + id + "-provider"}
        aria-label={id + " provider"}
        value={value.provider}
        onChange={(e) => change({ provider: e.target.value as CommanderProvider })}
      >
        {providerIds.map((p) => (
          <option disabled={app.providers.get(p)?.installed === false} key={p} value={p}>
            {providerNames[p]}
          </option>
        ))}
      </Select>
      <Input
        id={"workflow-" + id + "-model"}
        list={"models-" + value.provider}
        placeholder="Default model"
        maxLength={256}
        aria-label={id + " model"}
        value={value.model ?? ""}
        onChange={(e) => change({ provider: value.provider, model: e.target.value || undefined })}
      />
    </>
  );
}
function Implementation({
  app,
  plan,
  run,
}: {
  app: Workspace;
  plan: CommanderPlan;
  run: (command: CommanderCommand) => void;
}) {
  const [route, setRoute] = useState<CommanderRoute>({
    provider: plan.provider,
    model: plan.model,
  });
  const [consent, setConsent] = useState(false);
  const [fallbacks, setFallbacks] = useState<CommanderRoute[]>([]);
  const manual = app.current!.workflow!.tier === 4;
  const reuse =
    plan.canResume &&
    plan.provider === route.provider &&
    (route.model?.trim() ?? "") === (plan.model ?? "");
  const update = (next: CommanderRoute[]) => {
    setConsent(false);
    setFallbacks(next);
  };
  return (
    <section
      id="workflow-implement"
      className="flex w-[245px] shrink-0 flex-col gap-3 overflow-auto border-l pl-5 text-xs xl:w-[270px]"
    >
      <h3 className="text-sm font-semibold">Implementation</h3>
      <p id="workflow-reuse-note" className="leading-5 text-muted-foreground">
        {reuse
          ? "Resume planner session. Cache hits depend on the provider."
          : "Fresh handoff. The implementer receives the selected proposal."}
      </p>
      <Route
        app={app}
        id="implement"
        value={route}
        change={(v) => {
          setConsent(false);
          if (v.provider !== route.provider) setFallbacks([]);
          setRoute(v);
        }}
      />
      <Quota usage={app.usage.get(route.provider)} />
      {manual ? (
        <p>T4 requires manual handoffs.</p>
      ) : (
        <details id="workflow-fallbacks" className="border-y py-2.5">
          <summary className="font-medium">
            Automatic handoff {fallbacks.length ? "· " + fallbacks.length : "· Off"}
          </summary>
          <p className="my-2 leading-5 text-muted-foreground">
            After confirmed quota exhaustion, try authorized models in order. Each needs a fresh
            quota reading.
          </p>
          {providerIds
            .filter((p) => p !== route.provider)
            .map((p) => {
              const index = fallbacks.findIndex((f) => f.provider === p);
              const enabled = index >= 0;
              return (
                <div key={p} className="mb-2 grid gap-1">
                  <div className="flex items-center justify-between">
                    <label className="flex items-center gap-2">
                      <Checkbox
                        aria-label={"Allow fallback to " + providerNames[p]}
                        name="workflowFallbackProvider"
                        value={p}
                        checked={enabled}
                        onCheckedChange={(checked) =>
                          update(
                            checked
                              ? [...fallbacks, { provider: p }]
                              : fallbacks.filter((f) => f.provider !== p),
                          )
                        }
                      />
                      {providerNames[p]}
                    </label>
                    {enabled && (
                      <Select
                        className="w-14"
                        aria-label={p + " fallback order"}
                        value={index}
                        onChange={(e) => {
                          const next = [...fallbacks];
                          next.splice(Number(e.target.value), 0, ...next.splice(index, 1));
                          update(next);
                        }}
                      >
                        {fallbacks.map((_, i) => (
                          <option value={i} key={i}>
                            {i + 1}
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                  {enabled && (
                    <Input
                      placeholder="Default model"
                      maxLength={128}
                      list={"models-" + p}
                      name={"workflowFallbackModel-" + p}
                      aria-label={p + " fallback model"}
                      value={fallbacks[index].model ?? ""}
                      onChange={(e) =>
                        update(
                          fallbacks.map((f) =>
                            f.provider === p
                              ? { provider: p, model: e.target.value || undefined }
                              : f,
                          ),
                        )
                      }
                    />
                  )}
                </div>
              );
            })}
        </details>
      )}
      <label className="flex items-start gap-2 leading-5">
        <Checkbox
          className="mt-1"
          id="workflow-write-confirm"
          aria-label="Allow workspace writes"
          checked={consent}
          onCheckedChange={(checked) => setConsent(checked)}
        />
        Allow workspace writes for this implementation and its fallbacks.
      </label>
      <Button
        id="workflow-implement-button"
        variant="default"
        disabled={!consent || app.busy || !!recoveryTarget(app.current!)}
        onClick={() => {
          if (consent && plan.turnId) {
            setConsent(false);
            run({
              type: "workflows.implement",
              taskId: app.current!.task.id,
              planTurnId: plan.turnId,
              implementer: route,
              allowWorkspaceWrite: true,
              fallbacks,
            });
          }
        }}
      >
        Start implementation
      </Button>
    </section>
  );
}

export function Workflow({
  app,
  expanded,
  setExpanded,
  revise,
  handoff,
}: {
  app: Workspace;
  expanded: boolean;
  setExpanded: (v: boolean) => void;
  revise: () => void;
  handoff: () => void;
}) {
  const current = app.current!;
  const workflow = current.workflow!;
  const task = current.task;
  const compare = workflow.phase === "compare";
  const [id, setId] = useState(workflow.selectedTurnId);
  const selected =
    workflow.plans.find((p) => p.turnId === id && usable(p)) ?? workflow.plans.find(usable);
  const [reader, setReader] = useState(false);
  const [judge, setJudge] = useState<CommanderRoute>({ provider: app.route.provider });
  const [verifier, setVerifier] = useState<CommanderRoute>({ provider: app.route.provider });
  const [manual, setManual] = useState(false);
  const latest = current.turns.at(-1);
  const running = app.events.filter((e) => e.type === "turn.prepared");
  const route = running.at(-1) ?? latest;
  const locked = !!recoveryTarget(current) || app.busy;
  const run = (cmd: CommanderCommand) => void app.run(cmd).catch((e) => app.notify(String(e)));
  useEffect(() => {
    if (!expanded) return;
    for (const p of providerIds) {
      const status = app.providers.get(p);
      if (status?.installed && status.capabilities.usage) void app.loadUsage(p).catch(() => {});
    }
  }, [expanded, app.loadUsage, app.providers]);
  const phase =
    app.active?.type === "workflows.implement"
      ? "implementing"
      : app.active?.type === "workflows.verify"
        ? "verifying"
        : workflow.phase;
  return (
    <section
      id="workflow-panel"
      className={cn(
        "flex min-h-0 flex-col px-5",
        expanded ? "flex-1 gap-4 pb-4" : "shrink-0 border-b",
      )}
      aria-label="Workflow"
    >
      <header className="flex min-h-11 shrink-0 items-center gap-3 text-xs">
        <strong className="font-semibold capitalize">
          {workflow.kind} · T{workflow.tier}
        </strong>
        <span id="workflow-phase" className="capitalize">
          {phase}
        </span>
        <span role="status" className="min-w-0 flex-1 truncate text-muted-foreground">
          {running.length > 1
            ? "Quota reached · " + running.map((r) => providerNames[r.provider]).join(" → ")
            : compare && phase === "compare"
              ? workflow.plans.filter(usable).length + " of " + workflow.plans.length + " ready"
              : route
                ? [route.provider, route.model].filter(Boolean).join(" · ")
                : ""}
          {app.active?.type === "workflows.implement" &&
            (app.active.fallbacks.length ? " · Auto handoff on" : " · Manual handoff")}
        </span>
        <Button id="expand-plans" size="xs" variant="ghost" onClick={() => setReader(true)}>
          <IconColumns3 />
          Full comparison
        </Button>
        <Button
          id="workflow-toggle"
          size="xs"
          disabled={!!app.active}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Conversation" : compare ? "Choose plan" : "Review & verify"}
        </Button>
      </header>
      {workflow.checkpoint && !expanded && (
        <details className="pb-2 text-xs text-muted-foreground">
          <summary>
            {workflow.checkpoint.includes("quota exhausted")
              ? "Quota handoff · Inspect checkpoint"
              : "Inspect checkpoint"}
          </summary>
          <p id="workflow-checkpoint" className="max-h-32 overflow-auto whitespace-pre-wrap pt-2">
            {workflow.checkpoint}
          </p>
        </details>
      )}
      <div hidden={!expanded || !compare} className="flex min-h-0 flex-1 gap-5">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <Plans
            app={app}
            selected={selected}
            reader={reader}
            close={() => setReader(false)}
            choose={(plan) => {
              setId(plan.turnId);
              setExpanded(true);
            }}
          />
          {workflow.plans.filter(usable).length > 1 && workflow.plans.length < 4 && (
            <div className="flex w-fit max-w-full items-center gap-2 text-xs">
              <span>Judge</span>
              <Route app={app} id="judge" value={judge} change={setJudge} />
              <Button
                id="workflow-synthesize-button"
                disabled={locked}
                onClick={() => run({ type: "workflows.synthesize", taskId: task.id, judge })}
              >
                <IconSparkles />
                Ask judge
              </Button>
              {app.active?.type === "workflows.synthesize" && (
                <Button onClick={app.stop}>Stop</Button>
              )}
            </div>
          )}
        </div>
        {selected && compare && (
          <Implementation key={selected.turnId} app={app} plan={selected} run={run} />
        )}
      </div>
      {expanded && !compare && (
        <div className="mx-auto grid w-full max-w-[1160px] gap-4 overflow-auto">
          {workflow.phase === "paused" && !locked && task.status !== "completed" && (
            <Button
              className="justify-self-start"
              onClick={() => {
                setManual(true);
                handoff();
              }}
            >
              Choose a handoff provider
            </Button>
          )}
          {task.status !== "completed" && workflow.selectedTurnId && (
            <div className="grid grid-cols-[auto_150px_180px_1fr_auto] items-center gap-3 text-xs">
              <strong>Verify with</strong>
              <Route app={app} id="verify" value={verifier} change={setVerifier} />
              <Quota usage={app.usage.get(verifier.provider)} />
              <Button
                id="workflow-verify-button"
                disabled={locked}
                onClick={() => run({ type: "workflows.verify", taskId: task.id, verifier })}
              >
                Run verification
              </Button>
            </div>
          )}
          <Review
            workflow={workflow}
            task={task}
            turns={current.turns}
            messages={current.messages}
            onRevise={revise}
            busy={locked}
            onComplete={() =>
              run({
                type: "tasks.update",
                taskId: task.id,
                status: task.status === "completed" ? "open" : "completed",
              })
            }
          />
        </div>
      )}
      {manual && !expanded && !app.busy && workflow.phase === "paused" && (
        <p className="pb-2 text-xs">Choose a provider and model, then describe what to continue.</p>
      )}
    </section>
  );
}
