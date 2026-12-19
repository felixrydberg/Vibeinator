import { ActivityMark, ElapsedTime } from "./ActivityMark.tsx";
import { AsciiWaveBackground } from "./AsciiWaveBackground.tsx";
import { memo, useLayoutEffect, useRef, useState } from "react";
import type { Snapshot, Workspace } from "./types.ts";
import { providerNames } from "./types.ts";
import { cn } from "./components/ui/controls.tsx";
import { recordedTokenText } from "../../../packages/shared/src/usageDisplay.ts";
import type { CommanderEvent } from "../../../packages/contracts/src/commander.ts";

function Message({ role, author, text }: { role: string; author: string; text: string }) {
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
      {role === "assistant" && <div className="mb-1.5 text-xs font-semibold">{author}</div>}
      <div className="message-content whitespace-pre-wrap text-chat leading-[1.65] [overflow-wrap:anywhere]">
        {text}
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
        ? [providerNames[turn.provider], turn.model].filter(Boolean).join(" · ")
        : "Agent";
    return <Message key={m.id} role={m.role} author={author} text={m.content} />;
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
export function Transcript({
  app,
  requestId,
  hidden,
}: {
  app: Workspace;
  requestId: string | null;
  hidden: boolean;
}) {
  const view = useRef<HTMLDivElement>(null);
  const attached = useRef(true);
  const [streams, setStreams] = useState<Map<string, string>>(new Map());
  const current = app.current!;
  const streaming =
    app.active?.type.startsWith("turns.") ||
    app.active?.type === "workflows.implement" ||
    app.active?.type === "workflows.verify";
  useLayoutEffect(() => {
    setStreams(new Map());
    if (!requestId || !streaming) return;
    const text = new Map<string, string>();
    let frame = 0;
    const remove = window.commander.onEvent((event) => {
      if (event.requestId !== requestId || event.type !== "turn.text.delta") return;
      text.set(event.turnId, (text.get(event.turnId) ?? "") + event.text);
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          setStreams(new Map(text));
        });
    });
    return () => {
      remove();
      cancelAnimationFrame(frame);
    };
  }, [requestId, streaming]);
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
      {!hidden && !current.messages.length && !streaming && <AsciiWaveBackground />}
      <div className="mx-auto flex min-h-full max-w-[820px] flex-col gap-5 px-7 py-7">
        <History current={current} />
        {!current.messages.length && !streaming && (
          <div className="my-auto text-center">
            <h2 className="text-xl font-semibold tracking-tight">{current.task.title}</h2>
            <p className="mx-auto mt-2 max-w-lg whitespace-pre-wrap text-muted-foreground">
              {current.task.objective || "Send a message to start this thread."}
            </p>
          </div>
        )}
        {streaming && app.active && (
          <>
            {"prompt" in app.active && app.active.prompt && (
              <Message role="user" text={app.active.prompt} author="You" />
            )}
            {[...streams].map(([id, text]) => {
              const start = app.events.find((e) => e.type === "turn.prepared" && e.turnId === id);
              return (
                <Message
                  key={id}
                  role="assistant"
                  text={text}
                  author={
                    start?.type === "turn.prepared"
                      ? providerNames[start.provider]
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
              <ElapsedTime key={requestId} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
