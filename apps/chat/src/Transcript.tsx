import { ActivityMark, ElapsedTime } from "./ActivityMark.tsx";
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { findLinks } from "./links.ts";
import type { StreamPart } from "./liveStream.ts";
import type { Snapshot, Workspace } from "./types.ts";
import { providerNames } from "./types.ts";
import { cn } from "./components/ui/controls.tsx";
import { recordedTokenText } from "../../../packages/shared/src/usageDisplay.ts";
import {
  providerEffortLabel,
  providerModelLabel,
} from "../../../packages/shared/src/providerModelDisplay.ts";
import type { CommanderEvent } from "../../../packages/contracts/src/commander.ts";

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
function Message({
  role,
  author,
  text,
  parts,
}: {
  role: string;
  author: string;
  text: string;
  parts?: readonly StreamPart[];
}) {
  const visibleParts = parts?.filter((part) => part.text.length > 0);
  const content = (raw: string) => (role === "user" ? linked(raw) : raw);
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
              <div key={part.id ?? "unsegmented"}>{content(part.text)}</div>
            ))}
          </div>
        ) : (
          content(text)
        )}
      </div>
    </article>
  );
}
const History = memo(function History({ current }: { current: Snapshot }) {
  const turns = new Map(current.turns.map((t) => [t.id, t]));
  return current.messages.map((m) => {
    const turn = m.turnId ? turns.get(m.turnId) : null;
    const author =
      turn && turn.provider !== "unknown"
        ? [
            providerNames[turn.provider],
            turn.model ? providerModelLabel(turn.model, turn.reasoningEffort ?? undefined) : null,
            turn.reasoningEffort ? `${providerEffortLabel(turn.reasoningEffort)} effort` : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : "Agent";
    return (
      <Message key={m.id} role={m.role} author={author} text={m.content} parts={m.contentParts} />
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
      return "Approval required";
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
        <History current={current} />
        {!current.messages.length && !stream && (
          <div className="my-auto text-center">
            <h2 className="text-xl font-semibold tracking-tight">{current.task.title}</h2>
            <p className="mx-auto mt-2 max-w-lg whitespace-pre-wrap text-muted-foreground">
              {current.task.objective || "Send a message to start this thread."}
            </p>
          </div>
        )}
        {stream && app.active && (
          <>
            {"prompt" in app.active && app.active.prompt && (
              <Message role="user" text={app.active.prompt} author="You" />
            )}
            {[...streams].map(([id, parts]) => {
              const start = app.events.find((e) => e.type === "turn.prepared" && e.turnId === id);
              return (
                <Message
                  key={id}
                  role="assistant"
                  text={parts.map((part) => part.text).join("")}
                  parts={parts}
                  author={
                    start?.type === "turn.prepared"
                      ? [
                          providerNames[start.provider],
                          start.model ? providerModelLabel(start.model) : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : providerNames[app.provider]
                  }
                />
              );
            })}
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span role="status" className="flex items-center gap-2">
                <ActivityMark />
                <span className="activity-label">{status(app.events.at(-1))}</span>
              </span>
              <ElapsedTime start={stream.start} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
