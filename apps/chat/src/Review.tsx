import type {
  CommanderMessage,
  CommanderTask,
  CommanderTurn,
  CommanderWorkflow,
} from "../../../packages/contracts/src/commander.ts";
import { Button } from "./components/ui/controls.tsx";

export type ReviewProps = {
  workflow: CommanderWorkflow;
  task: CommanderTask;
  messages: readonly CommanderMessage[];
  turns: readonly CommanderTurn[];
  onRevise: () => void;
  onComplete: () => void;
  busy?: boolean;
};

export function Review({
  workflow,
  task,
  turns,
  messages,
  onRevise,
  onComplete,
  busy = false,
}: ReviewProps) {
  const latest = turns.at(-1);
  const complete = task.status === "completed";
  const implementation = turns.findLast((t) => t.permissionProfile === "workspace-write");
  const response = (id?: string) =>
    messages.findLast((m) => m.role === "assistant" && m.turnId === id)?.content;
  return (
    <section
      id="workflow-verify"
      className="grid gap-3 border-t border-border pt-3"
      aria-label="Implementation review"
    >
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-medium text-foreground">Results and evidence</h2>
          <p className="whitespace-pre-wrap text-xs text-muted-foreground">
            {workflow.checkpoint ||
              "Review the recorded implementation evidence before continuing."}
          </p>
        </div>
        <span className="rounded bg-muted px-2 py-1 text-[11px] text-muted-foreground">
          {complete ? "Complete" : workflow.phase}
        </span>
      </div>
      <div className="grid gap-2 text-xs md:grid-cols-[1fr_1fr_2fr]">
        <div className="min-w-0 border-t py-3 [overflow-wrap:anywhere]">
          <div className="font-medium text-foreground">Implementation</div>
          <div className="mt-1 text-muted-foreground">
            {implementation
              ? [implementation.provider, implementation.model, implementation.outcome]
                  .filter(Boolean)
                  .join(" · ")
              : "No write turn recorded"}
            {implementation && (
              <details className="mt-2">
                <summary>Implementation report</summary>
                <p className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap">
                  {response(implementation.id) || "No report recorded"}
                </p>
              </details>
            )}
          </div>
        </div>
        <div className="min-w-0 border-t py-3 [overflow-wrap:anywhere]">
          <div className="font-medium text-foreground">Acceptance</div>
          <div className="mt-1 text-muted-foreground">
            {task.finishCondition || "No finish condition recorded"}
            <p className="mt-2">{latest?.finishVerdict ?? "No verdict reported"}</p>
          </div>
        </div>
        <div className="min-w-0 border-t py-3 [overflow-wrap:anywhere]">
          <div className="font-medium text-foreground">
            {workflow.phase === "reviewed" ? "Reviewer findings" : "Latest response"}
          </div>
          <div className="mt-1 max-h-[45vh] overflow-y-auto whitespace-pre-wrap leading-5 text-muted-foreground">
            {[latest?.finishEvidence, response(latest?.id)].filter(Boolean).join("\n") ||
              "No response recorded"}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy || complete} onClick={onRevise}>
          Request revision
        </Button>
        <Button size="sm" variant="default" disabled={busy} onClick={onComplete}>
          {complete ? "Reopen thread" : "Mark complete"}
        </Button>
      </div>
    </section>
  );
}
