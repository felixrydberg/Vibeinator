import { useState } from "react";
import { IconListDetails } from "@tabler/icons-react";

import type { CommanderMessage } from "../../../packages/contracts/src/commander.ts";
import { Button, Modal } from "./components/ui/controls.tsx";
import { providerNames, type Snapshot } from "./types.ts";
import {
  providerEffortLabel,
  providerModelLabel,
} from "../../../packages/shared/src/providerModelDisplay.ts";

function lineBreakCounts(text: string) {
  let lf = 0;
  let crlf = 0;
  let cr = 0;

  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\r") {
      if (text[index + 1] === "\n") {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    } else if (text[index] === "\n") {
      lf += 1;
    }
  }

  return { lf, crlf, cr };
}

function MessageField({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="break-all font-mono text-ui-sm">{value}</dd>
    </div>
  );
}

function messageOptionLabel(message: CommanderMessage, index: number) {
  const preview = JSON.stringify(message.content.slice(0, 64)) ?? '""';
  const suffix = message.content.length > 64 ? "…" : "";
  return `${index + 1} · ${message.role} · ${preview}${suffix}`;
}

export function MessageDetails({ current }: { current: Snapshot }) {
  const [open, setOpen] = useState(false);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const selectedMessage = open
    ? (current.messages.find((message) => message.id === selectedMessageId) ??
      current.messages.at(-1) ??
      null)
    : null;
  const selectedTurn = selectedMessage?.turnId
    ? current.turns.find((turn) => turn.id === selectedMessage.turnId)
    : undefined;
  const breaks = selectedMessage ? lineBreakCounts(selectedMessage.content) : null;
  const model = selectedTurn
    ? [
        selectedTurn.provider === "unknown"
          ? "Unknown provider"
          : providerNames[selectedTurn.provider],
        selectedTurn.model
          ? providerModelLabel(selectedTurn.model, selectedTurn.reasoningEffort ?? undefined)
          : null,
        selectedTurn.reasoningEffort
          ? `${providerEffortLabel(selectedTurn.reasoningEffort)} effort`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "Not recorded";

  return (
    <>
      <section className="border-t p-3">
        <Button
          variant="ghost"
          className="w-full justify-start gap-2 px-1"
          onClick={() => {
            setSelectedMessageId(current.messages.at(-1)?.id ?? null);
            setOpen(true);
          }}
        >
          <IconListDetails size={16} className="text-muted-foreground" />
          <span>Message details</span>
          <span className="ml-auto tabular-nums text-muted-foreground">
            {current.messages.length}
          </span>
        </Button>
      </section>

      {open && (
        <Modal
          open={open}
          onClose={() => setOpen(false)}
          id="summary-message-details"
          title="Message details"
          className="w-[920px]"
        >
          <div className="space-y-4">
            <p className="text-ui-sm text-muted-foreground">
              Saved text is shown as a JSON string so line breaks remain visible: <code>\n</code> is
              LF and <code>\r\n</code> is CRLF. The composer trims whitespace at both ends before
              sending.
            </p>

            {current.messages.length === 0 ? (
              <p className="text-muted-foreground">This chat has no saved messages.</p>
            ) : (
              <>
                <label className="block space-y-1.5">
                  <span className="font-medium">Message</span>
                  <select
                    className="w-full rounded-md border bg-background px-3 py-2 text-ui-sm"
                    value={selectedMessage?.id ?? ""}
                    onChange={(event) => setSelectedMessageId(event.target.value)}
                  >
                    {current.messages.map((message, index) => (
                      <option key={message.id} value={message.id}>
                        {messageOptionLabel(message, index)}
                      </option>
                    ))}
                  </select>
                </label>

                {selectedMessage && breaks && (
                  <>
                    <dl className="grid grid-cols-2 gap-3 rounded-md border bg-muted/30 p-3 text-ui-sm sm:grid-cols-3">
                      <MessageField label="Role" value={selectedMessage.role} />
                      <MessageField label="Ordinal" value={String(selectedMessage.ordinal)} />
                      <MessageField label="Model" value={model || "Not recorded"} />
                      <MessageField
                        label="Turn ID"
                        value={selectedMessage.turnId ?? "Not recorded"}
                      />
                      <MessageField
                        label="Created"
                        value={new Date(selectedMessage.createdAt).toLocaleString()}
                      />
                      <MessageField
                        label="Characters"
                        value={String(Array.from(selectedMessage.content).length)}
                      />
                      <MessageField label="LF" value={String(breaks.lf)} />
                      <MessageField label="CRLF" value={String(breaks.crlf)} />
                      <MessageField label="CR" value={String(breaks.cr)} />
                      <div className="col-span-2 min-w-0 space-y-0.5 sm:col-span-3">
                        <dt className="text-muted-foreground">Message ID</dt>
                        <dd className="break-all font-mono text-ui-sm">{selectedMessage.id}</dd>
                      </div>
                    </dl>

                    <section className="space-y-1.5">
                      <h3 className="font-semibold">Saved text (escaped)</h3>
                      <pre className="max-h-[45dvh] overflow-auto whitespace-pre-wrap break-all rounded-md border bg-background p-3 font-mono text-ui-sm">
                        {JSON.stringify(selectedMessage.content)}
                      </pre>
                    </section>

                    <section className="space-y-1.5">
                      <h3 className="font-semibold">Provider message parts</h3>
                      {selectedMessage.contentParts?.length ? (
                        <div className="space-y-2">
                          {selectedMessage.contentParts.map((part, index) => (
                            <article key={part.id} className="space-y-1 rounded-md border p-3">
                              <p className="text-ui-sm text-muted-foreground">
                                Part {index + 1} · {part.complete ? "complete" : "incomplete"} ·{" "}
                                <span className="font-mono">{part.id}</span>
                              </p>
                              <pre className="overflow-auto whitespace-pre-wrap break-all font-mono text-ui-sm">
                                {JSON.stringify(part.text)}
                              </pre>
                            </article>
                          ))}
                        </div>
                      ) : (
                        <p className="text-ui-sm text-muted-foreground">
                          This provider turn did not record message part IDs, so the saved text
                          cannot be split reliably.
                        </p>
                      )}
                    </section>
                  </>
                )}
              </>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
