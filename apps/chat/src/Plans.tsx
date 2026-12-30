import { useState } from "react";
import { IconCheck } from "@tabler/icons-react";
import type { CommanderPlan } from "../../../packages/contracts/src/commander.ts";
import { providerNames, type Workspace } from "./types.ts";
import { topics } from "./topics.ts";
import { Markdown, fencedLines } from "./Markdown.tsx";
import { Button, Checkbox, Modal, Select, cn } from "./components/ui/controls.tsx";
import { Quota } from "./Providers.tsx";
export function usable(plan: CommanderPlan) {
  return !!plan.turnId && plan.outcome === "completed" && !!plan.text.trim();
}
type Props = {
  app: Workspace;
  selected: CommanderPlan | undefined;
  choose: (p: CommanderPlan) => void;
  reader: boolean;
  close: () => void;
};
function passages(text: string, topic: string) {
  const filter = topics.find((t) => t.id === topic);
  if (!filter || topic === "all") return text;
  const sections = text.split(
    /\n(?=(?:#{1,6}\s+|\*{0,2}(?:approach|architecture|phases|phase \d+|steps|files|risks|verification|testing|assumptions)\b))/i,
  );
  const matches = (value: string) =>
    filter.terms.some((term) => value.toLowerCase().includes(term));
  const headings = sections.filter((section) => {
    const heading = section
      .split("\n", 1)[0]
      .replace(/^#+\s*|\*\*/g, "")
      .split(":", 1)[0]
      .trim()
      .toLowerCase();
    return filter.terms.some((term) => heading.startsWith(term));
  });
  if (headings.length) return headings.join("\n\n");
  return (
    text
      .split(/\n\s*\n/)
      .filter(matches)
      .join("\n\n") || "No matching passages."
  );
}
export function PlanText({ text, topic, full }: { text: string; topic: string; full: boolean }) {
  // Planners often write bare section names, which Markdown would show as ordinary lines.
  const source = fencedLines(passages(text, topic))
    .map(({ line, code }) =>
      code
        ? line
        : line.replace(
            /^\*{0,2}(Approach|Architecture|Steps|Phases|Files|Risks|Testing|Verification|Assumptions)\*{0,2}:? *(?=\r?\n?$)/i,
            "**$1**",
          ),
    )
    .join("");
  return (
    <div
      tabIndex={full ? 0 : undefined}
      className="block min-h-0 flex-1 overflow-y-auto pr-1 text-left leading-relaxed [overflow-wrap:anywhere]"
    >
      <Markdown text={source} links={full} />
    </div>
  );
}
export function Plans({ app, selected, choose, reader, close }: Props) {
  const [topic, setTopic] = useState("all");
  const [focus, setFocus] = useState(false);
  const workflow = app.current!.workflow!;
  const editable = workflow.phase === "compare" && !app.busy;
  function columns(full: boolean) {
    return workflow.plans
      .filter((p) => !full || !focus || !selected || p === selected)
      .map((p) => {
        const active = p === selected;
        const title = providerNames[p.provider];
        const info = (
          <div className="flex items-center justify-between gap-2">
            <strong className="flex items-center gap-1 font-semibold">
              {active && <IconCheck size={14} />}
              {title}
            </strong>
            <span className="text-[11px] text-muted-foreground capitalize">{p.outcome}</span>
          </div>
        );
        const content = (
          <>
            <span className="block truncate text-left text-xs text-muted-foreground">
              {p.model || "Default model"}
            </span>
            {p.reason && (
              <span className="line-clamp-3 text-left text-xs text-destructive [overflow-wrap:anywhere]">
                {p.reason}
              </span>
            )}
            <PlanText
              key={full ? topic : "all"}
              text={p.text || "No proposal returned."}
              full={full}
              topic={full ? topic : "all"}
            />
          </>
        );
        return (
          <article
            key={p.taskId}
            className={cn(
              "workflow-plan-card flex min-h-0 min-w-[180px] flex-1 flex-col gap-3 border-t-2 p-3",
              active ? "border-foreground bg-muted/70" : "border-border",
            )}
          >
            {full ? (
              <>
                {info}
                {content}
              </>
            ) : (
              <button
                type="button"
                className="workflow-plan-select flex min-h-0 flex-1 flex-col gap-3 rounded-sm [&>*]:w-full"
                aria-pressed={active}
                disabled={!editable || !usable(p)}
                onClick={() => choose(p)}
              >
                {info}
                {content}
              </button>
            )}
            <footer className="grid gap-1 border-t pt-2 text-[11px] text-muted-foreground">
              <span>
                {p.totalTokens === null
                  ? "Tokens unavailable"
                  : p.totalTokens.toLocaleString() + " tokens"}
                {p.cachedInputTokens !== null &&
                  " · " + p.cachedInputTokens.toLocaleString() + " cached input"}
              </span>
              <Quota usage={app.usage.get(p.provider)} />
            </footer>
            {full && editable && (
              <Button
                disabled={!usable(p)}
                variant={active ? "default" : "outline"}
                onClick={() => {
                  choose(p);
                  close();
                }}
              >
                Use this plan
              </Button>
            )}
          </article>
        );
      });
  }
  return (
    <>
      {workflow.phase === "compare" && (
        <div id="workflow-plans" className="flex min-h-0 flex-1 gap-2 overflow-auto">
          {columns(false)}
        </div>
      )}
      <Modal
        id="plan-reader"
        open={reader}
        onClose={close}
        title="Compare proposals"
        className="flex h-[90vh] w-[95vw] max-w-[1740px] flex-col"
      >
        <div className="mb-4 flex items-center gap-5 text-xs">
          <label className="comparison-topic flex items-center gap-2 whitespace-nowrap">
            Compare by
            <Select value={topic} onChange={(e) => setTopic(e.target.value)}>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              checked={focus}
              disabled={!selected}
              onCheckedChange={(checked) => setFocus(checked)}
            />
            Focus selected plan
          </label>
        </div>
        <div id="plan-reader-content" className="flex min-h-0 flex-1 gap-3 overflow-auto">
          {columns(true)}
        </div>
      </Modal>
    </>
  );
}
