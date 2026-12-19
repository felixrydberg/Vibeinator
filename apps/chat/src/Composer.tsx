import { useState, useRef, useEffect } from "react";
import { Menu } from "@base-ui/react/menu";
import {
  IconArrowUp,
  IconPlayerStopFilled,
  IconPaperclip,
  IconDots,
  IconX,
} from "@tabler/icons-react";
import { dispatch, providerNames, type Workspace } from "./types.ts";
import { recoveryTarget } from "./Recovery.tsx";
import { Button, Hint, Input, Select, Textarea } from "./components/ui/controls.tsx";
import type { CommanderCommand } from "../../../packages/contracts/src/commander.ts";

export function Composer({
  app,
  focus,
}: {
  app: Workspace;
  focus: { mode: "revise" | "handoff" } | null;
}) {
  const current = app.current!;
  const last = current.turns.at(-1);
  const [text, setText] = useState("");
  const [recall, setRecall] = useState("");
  const [override, setOverride] = useState("");
  const prompt = useRef<HTMLTextAreaElement>(null);
  const provider = app.providers.get(app.provider);
  const resumable =
    !!last?.sessionRef && last.provider === app.provider && provider?.capabilities.resume;
  const mode =
    override ||
    (resumable
      ? "resume"
      : last && (last.provider !== app.provider || last.reconciledAsDelivered)
        ? "handoff"
        : "fresh");
  const disabled = app.busy || !!recoveryTarget(current) || current.task.status === "completed";
  useEffect(() => {
    setOverride("");
    setRecall("");
  }, [last?.id, app.provider]);
  useEffect(() => {
    if (focus) {
      if (focus.mode === "handoff") setOverride("handoff");
      prompt.current?.focus();
    }
  }, [focus]);
  async function send(continuing = false) {
    const message = text.trim();
    if (disabled || (!continuing && !message)) return;
    const route = {
      provider: app.provider,
      ...(app.model.trim() ? { model: app.model.trim() } : {}),
    };
    const taskId = current.task.id;
    const packet = recall ? { recallHandoffId: recall } : {};
    let cmd: CommanderCommand;
    if (continuing)
      cmd = {
        type: "turns.continue",
        taskId,
        ...route,
        ...packet,
        ...(message ? { prompt: message } : {}),
      };
    else if (mode === "handoff" && last)
      cmd = { type: "turns.handoff", sourceTurnId: last.id, ...route, prompt: message };
    else if (mode === "resume" && last && resumable)
      cmd = { type: "turns.resume", taskId, sourceTurnId: last.id, ...route, prompt: message };
    else if (mode === "fresh" && !last?.reconciledAsDelivered)
      cmd = { type: "turns.start", taskId, ...route, ...packet, prompt: message };
    else return;
    setText("");
    setRecall("");
    setOverride("");
    try {
      await app.run(cmd);
    } catch (e) {
      app.notify(String(e));
    }
  }
  async function attach() {
    try {
      const value = await dispatch({
        type: "recall.prepare",
        taskId: current.task.id,
        scope: "project",
        days: 7,
      });
      if ("handoff" in value && value.handoff) {
        setRecall(value.handoff.id);
        if (!last?.reconciledAsDelivered) setOverride("fresh");
      }
    } catch (e) {
      app.notify(String(e));
    }
  }
  return (
    <div className="mx-auto w-full max-w-[820px] px-6 pb-5 pt-2">
      <form
        id="composer"
        className="rounded-2xl border border-input bg-card p-2 shadow-xs focus-within:border-ring/60"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {recall && (
          <Button size="xs" onClick={() => setRecall("")}>
            Project recall · 7 days <IconX />
          </Button>
        )}
        <Textarea
          ref={prompt}
          id="prompt"
          aria-label="Message"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
          disabled={disabled}
          rows={2}
          placeholder={
            current.task.status === "completed"
              ? "Thread complete"
              : "Message " + providerNames[app.provider] + "…"
          }
          className="field-sizing-content max-h-40 min-h-14 resize-none border-0 bg-transparent text-chat shadow-none focus-visible:ring-0"
        />
        <div className="flex items-center gap-1">
          <Menu.Root>
            <Menu.Trigger
              aria-label="Thread actions"
              className="grid size-7 place-items-center rounded-md hover:bg-muted"
            >
              <IconDots size={17} />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="top" align="start" sideOffset={8} className="z-50">
                <Menu.Popup className="min-w-48 rounded-lg border bg-card p-1 text-ui-sm shadow-lg">
                  <Menu.Item
                    id="attach-recall"
                    disabled={disabled || !!last?.reconciledAsDelivered}
                    className="flex items-center gap-2 rounded-sm px-2 py-1.5 data-highlighted:bg-muted data-disabled:opacity-50"
                    onClick={() => void attach()}
                  >
                    <IconPaperclip size={14} />
                    Attach project recall
                  </Menu.Item>
                  <Menu.Item
                    id="continue-turn"
                    disabled={disabled}
                    className="rounded-sm px-2 py-1.5 data-highlighted:bg-muted data-disabled:opacity-50"
                    onClick={() => void send(true)}
                  >
                    Continue toward finish condition
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          <Select
            id="turn-mode"
            disabled={disabled}
            aria-label="Conversation action"
            className="w-auto border-transparent bg-transparent text-muted-foreground hover:bg-muted"
            value={mode}
            onChange={(e) => {
              setOverride(e.target.value);
              if (e.target.value !== "fresh") setRecall("");
            }}
          >
            <option value="fresh" disabled={!!last?.reconciledAsDelivered}>
              New turn
            </option>
            <option value="resume" disabled={!resumable}>
              Resume latest session
            </option>
            <option value="handoff" disabled={!last}>
              Hand off latest turn
            </option>
          </Select>
          <Input
            id="model"
            disabled={disabled}
            maxLength={256}
            list="model-options"
            aria-label="Model"
            placeholder="Default model"
            value={app.model}
            onChange={(e) => app.setModel(e.target.value)}
            className="w-36 border-transparent bg-transparent hover:bg-muted"
          />
          <datalist id="model-options">
            {provider?.models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          <span className="ml-auto text-[11px] text-muted-foreground">
            {app.active?.type === "workflows.implement"
              ? "Workspace write"
              : app.active?.type === "workflows.verify" ||
                  current.task.permissionProfile === "read-only"
                ? "Read-only"
                : "Workspace write"}
          </span>
          {app.busy && (
            <Button id="stop-turn" variant="destructive" onClick={app.stop}>
              <IconPlayerStopFilled />
              Stop
            </Button>
          )}
          <Hint label="Send · Enter">
            <Button
              id="send-turn"
              type="submit"
              variant="default"
              size="icon"
              className="rounded-full"
              aria-label="Send"
              disabled={disabled}
            >
              <IconArrowUp />
            </Button>
          </Hint>
        </div>
      </form>
    </div>
  );
}
