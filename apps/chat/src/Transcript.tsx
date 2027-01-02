import { IconBrandGithub } from "@tabler/icons-react";
import { ActivityMark, ElapsedTime } from "./ActivityMark.tsx";
import { Markdown } from "./Markdown.tsx";
import { Fragment, memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { findLinks } from "./links.ts";
import type { StreamPart } from "./liveStream.ts";
import { presentUserMessage } from "./messageDisplay.ts";
import type { Snapshot, Workspace } from "./types.ts";
import { visible } from "./Approval.tsx";
import { cn } from "./components/ui/controls.tsx";
import { recordedTokenText } from "../../../packages/shared/src/usageDisplay.ts";
import { externalUrl } from "../../../packages/contracts/src/desktop.ts";
import { replyLabel } from "./route.ts";
import type {
  CommanderApproval,
  CommanderEvent,
  CommanderMessageIssue,
} from "../../../packages/contracts/src/commander.ts";

function linked(text: string) {
  const nodes: ReactNode[] = [];
  let end = 0;
  for (const { from, to, url, github } of findLinks(text)) {
    nodes.push(
      text.slice(end, from),
      <a
        key={from}
        href={url}
        target="_blank"
        rel="noreferrer"
        className={github ? "link github" : "link"}
      >
        {text.slice(from, to)}
      </a>,
    );
    end = to;
  }
  return [...nodes, text.slice(end)];
}
function IssueChip({ issue }: { issue: CommanderMessageIssue }) {
  const href = externalUrl(`https://github.com/${issue.repo}/issues/${issue.number}`);
  const content = (
    <>
      <IconBrandGithub className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 text-muted-foreground">#{issue.number}</span>
      {issue.title && <span className="truncate">{issue.title}</span>}
    </>
  );
  const className =
    "flex w-fit max-w-full items-center gap-1.5 rounded-md bg-background/70 px-2 py-0.5 text-ui-sm";
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className={cn(className, "hover:underline")}>
      {content}
    </a>
  ) : (
    <span className={className}>{content}</span>
  );
}
function Message({
  role,
  author,
  text,
  issue,
  parts,
  streaming,
}: {
  role: string;
  author: string;
  text: string;
  issue?: CommanderMessageIssue;
  parts?: readonly StreamPart[];
  streaming?: boolean;
}) {
  const visibleParts = parts?.filter((part) => part.text.length > 0);
  const presented =
    role === "user" && !visibleParts?.length ? presentUserMessage(text, issue) : null;
  const body = (value: string) =>
    role === "assistant" ? (
      <Markdown text={value} streaming={streaming} />
    ) : role === "user" ? (
      linked(value)
    ) : (
      value
    );
  return (
    <article
      data-role={role}
      className={cn(
        "message min-w-0 max-w-full shrink-0",
        role === "user"
          ? "ml-auto w-fit max-w-[85%] rounded-xl bg-muted px-4 py-2.5"
          : role === "system"
            ? "text-muted-foreground"
            : "py-2",
      )}
    >
      {role === "assistant" && (
        <div className="mb-1.5 text-ui-xs font-medium text-muted-foreground">{author}</div>
      )}
      <div className="message-content whitespace-pre-wrap text-chat leading-[1.65] [overflow-wrap:anywhere]">
        {visibleParts?.length ? (
          <div className="space-y-2">
            {visibleParts.map((part) => (
              <div key={part.id ?? "unsegmented"}>{body(part.text)}</div>
            ))}
          </div>
        ) : presented ? (
          <div className={cn(presented.issue && presented.text && "flex flex-col gap-1.5")}>
            {presented.issue && <IssueChip issue={presented.issue} />}
            {presented.text && <div>{body(presented.text)}</div>}
          </div>
        ) : (
          body(text)
        )}
      </div>
    </article>
  );
}
const refusals = {
  user: "You declined",
  "read-only": "Declined because this task is read-only",
  stop: "Declined by Stop",
  commander: "Declined by Commander",
};
/** Actions that did not run, so a turn never hides a refusal behind its reply. */
function Refused({ approvals }: { approvals: readonly CommanderApproval[] }) {
  const refused = approvals.filter((a) => a.state === "declined" || a.state === "expired");
  if (!refused.length) return null;
  return (
    <ul className="approval-refused grid gap-1 text-xs text-muted-foreground">
      {refused.map((a) => (
        <li key={a.id} className="[overflow-wrap:anywhere]">
          {a.state === "expired"
            ? "Expired without an answer"
            : refusals[a.decidedBy as keyof typeof refusals]}{" "}
          · <code className="whitespace-pre-wrap">{visible(a.target)}</code>
        </li>
      ))}
    </ul>
  );
}
const History = memo(function History({
  current,
  approvals,
}: {
  current: Snapshot;
  approvals: readonly CommanderApproval[];
}) {
  const turns = new Map(current.turns.map((t) => [t.id, t]));
  const last = new Map(current.messages.map((m) => [m.turnId, m.id]));
  return current.messages.map((m) => {
    const turn = m.turnId ? turns.get(m.turnId) : null;
    const author = replyLabel(turn);
    return (
      <Fragment key={m.id}>
        <Message
          role={m.role}
          author={author}
          text={m.content}
          issue={m.issue}
          parts={m.contentParts}
        />
        {m.turnId && last.get(m.turnId) === m.id && (
          <Refused approvals={approvals.filter((a) => a.turnId === m.turnId)} />
        )}
      </Fragment>
    );
  });
});
function status(event?: CommanderEvent) {
  switch (event?.type) {
    case "turn.activity":
      return (event.state === "started" ? "Running" : "Finished") + " · " + event.activity;
    case "turn.status":
      return event.message || (event.status === "running" ? "Working…" : event.status);
    case "turn.usage":
      return recordedTokenText(event.usage);
    case "turn.finished":
      return event.outcome + " · " + event.evidence;
    case "turn.approval":
      return event.state === "required"
        ? "Approval required"
        : event.state === "denied"
          ? "Action declined"
          : "Working…";
    default:
      return "Working…";
  }
}
export function Transcript({ app, hidden }: { app: Workspace; hidden: boolean }) {
  const view = useRef<HTMLDivElement>(null);
  const attached = useRef(true);
  const [streams, setStreams] = useState<Map<string, StreamPart[]>>(new Map());
  const current = app.current!;
  const stream = app.stream;
  useLayoutEffect(() => {
    if (stream) return stream.subscribe(setStreams);
    setStreams(new Map());
  }, [stream]);
  useLayoutEffect(() => {
    const node = view.current!;
    if (hidden) return;
    const follow = () => {
      if (attached.current) node.scrollTop = node.scrollHeight;
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hidden]);
  useLayoutEffect(() => {
    const node = view.current!;
    if (!hidden && attached.current) node.scrollTop = node.scrollHeight;
  }, [hidden, streams, current, app.events]);
  // A turn from another client has no local stream, and History shows it only once its messages load.
  const refused = (
    <Refused
      approvals={app.approvals.filter(
        (a) =>
          a.taskId === current.task.id &&
          !current.messages.some((m) => m.turnId === a.turnId) &&
          // Another planner's own refusals are not part of this conversation.
          !current.workflow?.plans.some((plan) => plan.turnId === a.turnId),
      )}
    />
  );
  return (
    <div
      id="messages"
      ref={view}
      hidden={hidden}
      aria-label="Conversation"
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.clientHeight)
          attached.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
      }}
      className="relative isolate min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
    >
      <div className="mx-auto flex min-h-full max-w-[820px] flex-col gap-5 px-7 py-7">
        <History current={current} approvals={app.approvals} />
        {!current.messages.length && !stream && (
          <div className="my-auto text-center">
            <h2 className="text-xl font-semibold tracking-tight">{current.task.title}</h2>
            {current.workflow?.githubIssue ? (
              <div className="mt-3 flex justify-center">
                <IssueChip
                  issue={{
                    repo: current.workflow.githubIssue.repo,
                    number: current.workflow.githubIssue.number,
                  }}
                />
              </div>
            ) : (
              <p className="mx-auto mt-2 max-w-lg whitespace-pre-wrap text-muted-foreground">
                {current.task.objective || "Send a message to start this thread."}
              </p>
            )}
          </div>
        )}
        {stream && app.active ? (
          <>
            {(() => {
              const activeIssue = "githubIssue" in app.active ? app.active.githubIssue : undefined;
              const activePrompt =
                "displayPrompt" in app.active &&
                app.active.displayPrompt !== undefined &&
                (app.active.displayPrompt.length > 0 || activeIssue)
                  ? app.active.displayPrompt
                  : "prompt" in app.active && app.active.prompt
                    ? app.active.prompt
                    : "";
              return (
                (activePrompt || activeIssue) && (
                  <Message role="user" text={activePrompt} issue={activeIssue} author="You" />
                )
              );
            })()}
            {[...streams].map(([id, parts]) => {
              return (
                <Message
                  key={id}
                  role="assistant"
                  streaming
                  text={parts.map((part) => part.text).join("")}
                  parts={parts}
                  author={replyLabel(
                    app.liveTurns.get(id) ?? { provider: app.route.provider, model: null },
                  )}
                />
              );
            })}
            {refused}
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span role="status" className="flex items-center gap-2">
                <ActivityMark />
                <span className="activity-label">{status(app.events.at(-1))}</span>
              </span>
              <ElapsedTime start={stream.start} />
            </div>
          </>
        ) : (
          refused
        )}
      </div>
    </div>
  );
}
