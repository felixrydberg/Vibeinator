import * as React from "react";
import type {
  CommanderProvider,
  CommanderPanel,
} from "../../../packages/contracts/src/commander.ts";
import type { Workspace } from "./types.ts";
import { Button, Checkbox, Modal, Textarea, Select } from "./components/ui/controls.tsx";

const providers: readonly CommanderProvider[] = ["codex", "claude", "antigravity"];

export function Panel({ app }: { app: Workspace }) {
  const [open, setOpen] = React.useState(false);
  const [prompt, setPrompt] = React.useState("");
  const [seats, setSeats] = React.useState<CommanderProvider[]>(["codex", "claude", "antigravity"]);
  const [judge, setJudge] = React.useState<CommanderProvider>("claude");
  const [worktrees, setWorktrees] = React.useState(false);
  const [result, setResult] = React.useState<CommanderPanel | null>(null);
  const [error, setError] = React.useState("");
  async function run() {
    if (!app.project || seats.length < 2 || !prompt.trim()) return;
    setError("");
    setResult(null);
    try {
      const value = await app.run({
        type: "panels.run",
        projectId: app.project.id,
        prompt: prompt.trim(),
        providers: seats,
        judgeProvider: judge,
        ...(worktrees ? { useWorktrees: true } : {}),
      });
      if (!("panel" in value)) throw new Error("Panel returned an unexpected result.");
      setResult(value.panel);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Panel run failed.");
    }
  }
  return (
    <>
      <Button id="open-panel" size="sm" onClick={() => setOpen(true)}>
        Cross-provider panel
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Cross-provider panel"
        id="panel-dialog"
      >
        <div className="grid gap-3 text-xs">
          <label className="grid gap-1">
            Brief
            <Textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Ask multiple providers to weigh in"
            />
          </label>
          <fieldset className="grid gap-1">
            <legend>Seats</legend>
            {providers.map((provider) => (
              <label key={provider} className="flex gap-2 items-center">
                <Checkbox
                  checked={seats.includes(provider)}
                  onCheckedChange={(checked) =>
                    setSeats(
                      checked ? [...seats, provider] : seats.filter((item) => item !== provider),
                    )
                  }
                />
                {provider}
              </label>
            ))}
          </fieldset>
          <label className="grid gap-1">
            Judge
            <Select
              className="border border-border bg-background rounded px-2 py-1"
              value={judge}
              onChange={(e) => setJudge(e.target.value as CommanderProvider)}
            >
              {providers.map((provider) => (
                <option key={provider}>{provider}</option>
              ))}
            </Select>
          </label>
          <label className="flex gap-2 items-center">
            <Checkbox checked={worktrees} onCheckedChange={(checked) => setWorktrees(checked)} />
            Run seats in parallel worktrees
          </label>
          {error && <p className="text-destructive">{error}</p>}
          {result && (
            <div
              id="panel-results"
              className="grid gap-2 whitespace-pre-wrap border-t border-border pt-2"
            >
              <p>
                Panel {result.status} · {result.crossVendor ? "cross-vendor" : "single-vendor"}
              </p>
              {result.seats.map((seat) => (
                <article key={seat.provider}>
                  <strong>
                    {seat.provider} · {seat.outcome}
                  </strong>
                  <p>{seat.error ?? seat.assistantText}</p>
                </article>
              ))}
              <article>
                <strong>Judge · {result.judgeProvider}</strong>
                <p>{result.judgeText || "No judge output"}</p>
              </article>
            </div>
          )}
          <div className="flex justify-end">
            <Button
              disabled={!app.project || seats.length < 2 || !prompt.trim() || app.busy}
              onClick={() => void run()}
            >
              Run panel
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
