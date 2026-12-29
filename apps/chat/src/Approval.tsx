import { useState } from "react";
import { IconAlertTriangle } from "@tabler/icons-react";
import type { CommanderApprovalAnswer } from "../../../packages/contracts/src/commander.ts";
import { Button } from "./components/ui/controls.tsx";
import { providerNames, type Workspace } from "./types.ts";

const questions = {
  command: "wants to run a command",
  "file-change": "wants to change a file",
  "file-read": "wants to read a file",
  other: "needs permission",
};

/** Shows characters that would hide or reorder part of a command instead of rendering them. */
export function visible(text: string): string {
  return text.replace(/[^\P{C}\n\t]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

export function Approval({ app }: { app: Workspace }) {
  const [answering, setAnswering] = useState(false);
  const waiting = app.approvals.filter(
    (a) => a.state === "pending" && a.taskId === app.current?.task.id,
  );
  const request = waiting[0];
  if (!request) return null;
  const answer = (value: CommanderApprovalAnswer) => {
    setAnswering(true);
    void app.answerApproval(request.id, value).finally(() => setAnswering(false));
  };
  return (
    <div className="mx-auto w-full max-w-[820px] px-6 pb-2 pt-2">
      <section
        id="approval-card"
        aria-label="Permission request"
        data-approval={request.id}
        className="rounded-2xl border border-amber-500/40 bg-amber-500/5 p-4 shadow-xs"
      >
        <div className="flex min-w-0 items-start gap-3">
          <IconAlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
          />
          <div className="grid min-w-0 flex-1 gap-2">
            <p role="status" className="text-sm font-medium">
              {providerNames[request.provider]} {questions[request.kind]}
              {waiting.length > 1 && ` · ${waiting.length - 1} more waiting`}
            </p>
            <pre
              tabIndex={0}
              className="max-h-48 overflow-auto whitespace-pre-wrap text-xs [overflow-wrap:anywhere]"
            >
              {visible(request.target)}
            </pre>
            {request.reason && (
              <p className="max-h-24 overflow-auto whitespace-pre-wrap text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {visible(request.reason)}
              </p>
            )}
            {request.outsideSandbox && (
              <p className="text-xs text-muted-foreground">
                If allowed, this may run outside the provider&apos;s sandbox.
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button disabled={answering} onClick={() => answer("decline")}>
                Decline
              </Button>
              {request.canAllowThread && (
                <Button disabled={answering} onClick={() => answer("allow-thread")}>
                  Allow for this thread
                </Button>
              )}
              <Button variant="default" disabled={answering} onClick={() => answer("allow-once")}>
                Allow once
              </Button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
