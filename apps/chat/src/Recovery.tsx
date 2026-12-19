import { useState } from "react";
import type { Snapshot, Workspace } from "./types.ts";
import { Button, Select, Modal, Textarea } from "./components/ui/controls.tsx";

export type RecoveryTarget = { id: string; title: string };

function unresolved(turn: Snapshot["turns"][number] | null | undefined): boolean {
  return Boolean(
    turn &&
    !turn.reconciledAsDelivered &&
    (turn.deliveryState === "uncertain" ||
      turn.outcome === "uncertain" ||
      (turn.outcome === null && turn.deliveryState !== "not-started")),
  );
}

export function recoveryTarget(current: Snapshot): RecoveryTarget | null {
  const latest = current.turns.at(-1);
  if (latest && unresolved(latest)) return { id: latest.id, title: "Delivery needs review" };
  const pending = current.workflow?.plans.find(
    (plan) => plan.outcome === "uncertain" && plan.turnId,
  );
  return pending?.turnId
    ? { id: pending.turnId, title: `${pending.provider} plan delivery needs review` }
    : null;
}

export function Recovery({ app }: { app: Workspace }) {
  const current = app.current;
  const target = current ? recoveryTarget(current) : null;
  const [resolution, setResolution] = useState<
    "" | "not-delivered" | "delivered" | "completed" | "failed" | "cancelled"
  >("");
  const [evidence, setEvidence] = useState("");
  const [open, setOpen] = useState(false);
  if (!target || !current) return null;
  async function save() {
    if (!resolution || !evidence.trim()) return;
    await app.run({
      type: "turns.reconcile",
      turnId: target!.id,
      resolution,
      evidence: evidence.trim(),
    });
    setEvidence("");
    setOpen(false);
  }
  return (
    <section
      id="recovery-panel"
      className="border border-border bg-card rounded-lg p-3 text-xs"
      data-turn={target.id}
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="font-medium">{target.title}</h2>
          <p className="text-muted-foreground">
            Commander will never replay this prompt automatically. Record what happened before
            continuing.
          </p>
        </div>
        <Button size="sm" onClick={() => setOpen(true)}>
          Review
        </Button>
      </div>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Record delivery outcome"
        id="recovery-dialog"
      >
        <div className="grid gap-3">
          {app.error && (
            <p role="alert" className="text-destructive">
              {app.error}
            </p>
          )}
          <label className="grid gap-1">
            Resolution
            <Select
              className="border border-border bg-background rounded px-2 py-1"
              value={resolution}
              onChange={(e) => setResolution(e.target.value as typeof resolution)}
            >
              <option value="" disabled>
                Choose an observed outcome
              </option>
              <option value="not-delivered">Not delivered</option>
              <option value="delivered">Delivered</option>
              <option value="completed">Completed</option>
              <option value="failed">Failed</option>
              <option value="cancelled">Cancelled</option>
            </Select>
          </label>
          <label className="grid gap-1">
            Evidence
            <Textarea
              value={evidence}
              onChange={(e) => setEvidence(e.target.value)}
              placeholder="What did you observe?"
            />
          </label>
          <div className="flex justify-end">
            <Button
              disabled={app.busy || !resolution || !evidence.trim()}
              onClick={() => void save().catch((e) => app.notify(String(e)))}
            >
              Save recovery note
            </Button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
