import { ActivityMark } from "./ActivityMark.tsx";
import { Button } from "./components/ui/controls.tsx";
import { providerNames, type Workspace } from "./types.ts";

export function Planning({ app }: { app: Workspace }) {
  if (app.active?.type !== "workflows.plan") return null;
  return (
    <div role="status" className="grid gap-1 rounded-2xl border border-input bg-card p-4 text-left">
      <p className="mb-1 truncate font-medium">{app.active.title}</p>
      {app.active.planners.map(({ provider }) => {
        const start = app.events.find((e) => e.type === "turn.prepared" && e.provider === provider);
        const finish =
          start && "turnId" in start
            ? app.events.find((e) => e.type === "turn.finished" && e.turnId === start.turnId)
            : null;
        return (
          <div key={provider} className="flex justify-between border-t py-2 text-ui-sm">
            {providerNames[provider]}
            <span className="capitalize text-muted-foreground">
              {finish?.type === "turn.finished" ? (
                finish.outcome
              ) : start ? (
                <>
                  <ActivityMark /> Planning
                </>
              ) : (
                "Waiting"
              )}
            </span>
          </div>
        );
      })}
      <Button className="justify-self-end" onClick={app.stop}>
        Stop planning
      </Button>
    </div>
  );
}
