import { useState, useRef, useEffect, type ReactNode } from "react";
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
import { Button, Hint, Modal, Select, Textarea } from "./components/ui/controls.tsx";
import { ModelSelector, resolveModelChoice, type ModelChoice } from "./ModelSelector.tsx";
import type {
  CommanderCommand,
  CommanderPermissionProfile,
} from "../../../packages/contracts/src/commander.ts";
import type { ProviderReasoningEffort } from "../../../packages/contracts/src/providerCli.ts";

export function Composer({
  app,
  focus,
  footerEnd,
}: {
  app: Workspace;
  focus: { mode: "revise" | "handoff" } | null;
  footerEnd?: ReactNode;
}) {
  const current = app.current!;
  const last = current.turns.at(-1);
  const [text, setText] = useState(() => app.drafts.get(current.task.id) ?? "");
  const [recall, setRecall] = useState("");
  const [override, setOverride] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState<ProviderReasoningEffort | "">("");
  const [pendingModel, setPendingModel] = useState<ModelChoice | null>(null);
  const [pendingSend, setPendingSend] = useState(false);
  const [confirmedHandoffKey, setConfirmedHandoffKey] = useState("");
  const prompt = useRef<HTMLTextAreaElement>(null);
  const provider = app.providers.get(app.provider);
  const { selectedModelOption, selectedModelEffort } = resolveModelChoice(app, {
    provider: app.provider,
    model: app.model,
    reasoningEffort,
  });
  // A thread with no turns starts from the last route sent to this provider.
  const lastRoute = last ? undefined : provider?.lastRoute;
  const rememberedModel =
    lastRoute?.model &&
    (provider!.models.includes(lastRoute.model) ||
      provider!.capabilities.modelAliases?.some(
        (option) =>
          option.id === lastRoute.model ||
          Object.values(option.effortModels ?? {}).includes(lastRoute.model!),
      ))
      ? lastRoute.model
      : "";
  const rememberedEffort =
    lastRoute?.reasoningEffort &&
    (lastRoute.model ?? "") === app.model &&
    provider!.capabilities.reasoningEfforts?.includes(lastRoute.reasoningEffort)
      ? lastRoute.reasoningEffort
      : "";
  const inheritedEffort =
    selectedModelOption?.effortModels !== undefined
      ? (selectedModelEffort ?? "")
      : last?.provider === app.provider
        ? (last.reasoningEffort ?? "")
        : rememberedEffort;
  const activeEffort = reasoningEffort || selectedModelEffort || "";
  const confirmationTitle =
    pendingModel && pendingModel.provider !== app.provider
      ? `Switch to ${providerNames[pendingModel.provider]}?`
      : "Confirm handoff?";
  const confirmationAction = !pendingModel
    ? "Confirm"
    : pendingSend
      ? `Send with ${providerNames[pendingModel.provider]}`
      : pendingModel.provider !== app.provider
        ? `Use ${providerNames[pendingModel.provider]}`
        : "Continue with handoff";
  const resumable =
    !!last?.sessionRef && last.provider === app.provider && provider?.capabilities.resume;
  const mode =
    override ||
    (resumable
      ? "resume"
      : last && (last.provider !== app.provider || last.reconciledAsDelivered)
        ? "handoff"
        : "fresh");
  const readOnly = !!app.active || !!recoveryTarget(current) || current.task.status === "completed";
  const disabled = readOnly || !app.canSend;
  function applyModelChoice(choice: ModelChoice) {
    if (choice.provider !== app.provider) {
      app.setProvider(choice.provider);
    }
    app.setModel(choice.model);
    setReasoningEffort(choice.reasoningEffort);
    setPendingModel(null);
  }
  function chooseModel(choice: ModelChoice) {
    const handoffKey = `${current.task.id}:${last?.id ?? ""}:${choice.provider}`;
    const requiresHandoff =
      !!last && (last.provider !== choice.provider || last.reconciledAsDelivered);
    if (requiresHandoff && confirmedHandoffKey !== handoffKey) {
      setPendingModel(choice);
      return;
    }
    applyModelChoice(choice);
  }
  function confirmModelChoice() {
    if (!pendingModel) return;
    const shouldSend = pendingSend;
    setConfirmedHandoffKey(`${current.task.id}:${last?.id ?? ""}:${pendingModel.provider}`);
    applyModelChoice(pendingModel);
    setPendingSend(false);
    if (shouldSend) void send(false, true);
  }
  function dismissModelChoice() {
    setPendingModel(null);
    setPendingSend(false);
  }
  function chooseEffort(choice: ModelChoice) {
    app.setModel(choice.model);
    setReasoningEffort(choice.reasoningEffort);
  }
  useEffect(() => {
    if (!app.model && rememberedModel) app.setModel(rememberedModel);
  }, [current.task.id, app.provider, rememberedModel]);
  useEffect(() => {
    setOverride("");
    setRecall("");
    setReasoningEffort(inheritedEffort);
  }, [last?.id, app.provider, app.model, inheritedEffort]);
  useEffect(() => {
    if (focus) {
      if (focus.mode === "handoff") setOverride("handoff");
      prompt.current?.focus();
    }
  }, [focus]);
  async function send(continuing = false, handoffConfirmed = false) {
    const message = text.trim();
    if (disabled || (!continuing && !message)) return;
    if (!continuing && mode === "handoff" && !handoffConfirmed) {
      const handoffKey = `${current.task.id}:${last?.id ?? ""}:${app.provider}`;
      if (confirmedHandoffKey !== handoffKey) {
        setPendingModel({
          provider: app.provider,
          model: app.model,
          reasoningEffort: activeEffort,
        });
        setPendingSend(true);
        return;
      }
    }
    const route = {
      provider: app.provider,
      ...(app.model.trim() ? { model: app.model.trim() } : {}),
      ...(activeEffort ? { reasoningEffort: activeEffort } : {}),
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
    app.drafts.delete(taskId);
    setText("");
    setRecall("");
    setOverride("");
    try {
      await app.run(cmd);
    } catch (e) {
      if (e instanceof Error && e.cause === "PROJECT_BUSY" && text) {
        app.drafts.set(taskId, text);
        setText(text);
      }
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
        className="flex flex-col gap-1"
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
        <div className="rounded-2xl border border-input bg-card p-2 shadow-xs focus-within:border-ring/60">
          <Textarea
            ref={prompt}
            id="prompt"
            aria-label="Message"
            value={text}
            onChange={(e) => {
              const value = e.target.value;
              if (value) app.drafts.set(current.task.id, value);
              else app.drafts.delete(current.task.id);
              setText(value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            disabled={readOnly}
            rows={2}
            placeholder={
              current.task.status === "completed"
                ? "Thread complete"
                : "Message " + providerNames[app.provider] + "…"
            }
            className="field-sizing-content max-h-40 min-h-14 resize-none border-0 bg-transparent text-chat shadow-none focus-visible:ring-0"
          />
          <div className="flex items-center justify-between gap-1 px-1">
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
                      disabled={app.busy || disabled || !!last?.reconciledAsDelivered}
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
                    {resumable && (
                      <Menu.Item
                        id="start-fresh-session"
                        disabled={disabled}
                        className="rounded-sm px-2 py-1.5 data-highlighted:bg-muted data-disabled:opacity-50"
                        onClick={() => setOverride("fresh")}
                      >
                        Start a fresh session
                      </Menu.Item>
                    )}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
            <Hint label={app.stream ? "Stop generation" : "Send · Enter"}>
              <Button
                id={app.stream ? "stop-turn" : "send-turn"}
                type={app.stream ? "button" : "submit"}
                variant={app.stream ? "destructive" : "default"}
                size="icon"
                className="rounded-full"
                aria-label={app.stream ? "Stop" : "Send"}
                disabled={!app.stream && disabled}
                onClick={app.stream ? app.stop : undefined}
              >
                {app.stream ? <IconPlayerStopFilled /> : <IconArrowUp />}
              </Button>
            </Hint>
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 px-1 pt-1">
          <ModelSelector
            app={app}
            value={{ provider: app.provider, model: app.model, reasoningEffort }}
            onModelChange={chooseModel}
            onEffortChange={chooseEffort}
            disabled={disabled}
          />
          <Hint label="Read-only can inspect the project. Workspace write also allows edits.">
            <Select
              id="permission-profile-select"
              aria-label="Permission profile"
              disabled={
                app.busy ||
                disabled ||
                current.workflow?.phase === "compare" ||
                current.workflow?.phase === "planning"
              }
              className="w-auto border-transparent bg-transparent text-muted-foreground hover:bg-muted"
              value={
                app.active?.type === "workflows.implement"
                  ? "workspace-write"
                  : app.active?.type === "workflows.verify"
                    ? "read-only"
                    : current.task.permissionProfile
              }
              onChange={(e) => {
                const permissionProfile = e.target.value as CommanderPermissionProfile;
                void app
                  .run({ type: "tasks.update", taskId: current.task.id, permissionProfile })
                  .catch((error) => app.notify(String(error)));
              }}
            >
              <option value="read-only">Read-only</option>
              <option value="workspace-write">Workspace write</option>
            </Select>
          </Hint>
          {footerEnd && <div className="ml-auto">{footerEnd}</div>}
        </div>
      </form>
      <Modal
        id="provider-handoff-confirmation"
        open={!!pendingModel}
        onClose={dismissModelChoice}
        title={confirmationTitle}
        className="w-[420px] max-w-[96vw]"
      >
        <div className="space-y-3 text-ui-sm text-muted-foreground">
          <p>
            {pendingSend ? "This message" : "Your next message"} will go to{" "}
            {pendingModel && providerNames[pendingModel.provider]}.
          </p>
          {last?.reconciledAsDelivered ? (
            <p>
              This turn was reconciled as delivered, so Commander must prepare a handoff before
              another message can be sent.
            </p>
          ) : (
            <p>
              {last?.provider === "unknown"
                ? "The latest turn used a legacy provider."
                : `The latest turn used ${last ? providerNames[last.provider] : "another provider"}.`}{" "}
              Commander will prepare a handoff for your next message instead of resuming that
              session.
            </p>
          )}
          <p>The selected provider also becomes active for new turns in other threads.</p>
        </div>
        <footer className="mt-5 flex justify-end gap-2">
          <Button onClick={dismissModelChoice}>Cancel</Button>
          <Button variant="default" onClick={confirmModelChoice}>
            {confirmationAction}
          </Button>
        </footer>
      </Modal>
    </div>
  );
}
