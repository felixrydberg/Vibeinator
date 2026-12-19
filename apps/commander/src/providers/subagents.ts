import {
  isProviderSubagentId,
  type ProviderEvent,
  type ProviderSubagent,
} from "../../../../packages/contracts/src/providerCli.ts";
import { redactProviderCredentials } from "../../../../packages/shared/src/providerCredentials.ts";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
  return isProviderSubagentId(value) && redactProviderCredentials(value) === value;
}

function safeText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return;
  const text = redactProviderCredentials(value).trim();
  if (!text) return;
  return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
}

type AgentState = Exclude<ProviderSubagent["state"], "message">;

export class SubagentTracker {
  private readonly states = new Map<string, AgentState>();
  private readonly messages = new Set<string>();
  private readonly background = new Set<string>();

  private update(events: ProviderEvent[], id: string, state: AgentState, label?: unknown) {
    if (this.states.get(id) === state) return;
    this.states.set(id, state);
    const name = safeText(label, 128);
    events.push({ type: "subagent", agent: { id, state, ...(name ? { name } : {}) } });
  }

  private message(
    events: ProviderEvent[],
    id: string,
    role: "user" | "assistant",
    value: unknown,
    key?: unknown,
  ) {
    const text = safeText(value, 4096);
    if (!text) return;
    const identity = JSON.stringify([id, role, typeof key === "string" ? key : null, text]);
    if (this.messages.has(identity)) return;
    this.messages.add(identity);
    events.push({ type: "subagent", agent: { id, state: "message", role, text } });
  }

  codex(item: Record<string, unknown>): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    const states = record(item.agents_states) ? item.agents_states : {};
    const receivers = new Set(
      Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [],
    );
    for (const id of Object.keys(states)) receivers.add(id);
    for (const id of receivers) {
      if (!identifier(id) || id === item.sender_thread_id) continue;
      const snapshot = states[id];
      const status = record(snapshot) ? snapshot.status : undefined;
      if (status === "not_found") continue;
      if (
        status === "running" ||
        status === "pending_init" ||
        (item.tool === "spawn_agent" && status === undefined)
      ) {
        this.update(events, id, "started");
      }
      if (
        receivers.size === 1 &&
        (item.tool === "spawn_agent" ||
          item.tool === "send_input" ||
          item.tool === "send_message" ||
          item.tool === "followup_task")
      ) {
        this.message(events, id, "user", item.prompt, item.id);
      }
      if (status === "completed" && record(snapshot)) {
        this.message(events, id, "assistant", snapshot.message);
        this.update(events, id, "completed");
      } else if (status === "errored" || status === "interrupted") {
        this.update(events, id, "failed");
      }
    }
    return events;
  }

  claude(frame: Record<string, unknown>): ProviderEvent[] {
    const events: ProviderEvent[] = [];
    if (frame.type === "system" && identifier(frame.tool_use_id)) {
      if (frame.subtype === "task_started" && frame.task_type === "local_agent") {
        this.update(events, frame.tool_use_id, "started", frame.subagent_type);
      }
      if (!this.states.has(frame.tool_use_id)) return events;
      if (frame.is_backgrounded === true) this.background.add(frame.tool_use_id);
      if (
        frame.subtype === "task_notification" &&
        (frame.status === "completed" || frame.status === "failed" || frame.status === "stopped")
      ) {
        this.update(
          events,
          frame.tool_use_id,
          frame.status === "completed" ? "completed" : "failed",
        );
      }
      return events;
    }
    if ((frame.type !== "assistant" && frame.type !== "user") || !record(frame.message))
      return events;
    const { content } = frame.message;
    const blocks = Array.isArray(content) ? content.filter(record) : [];
    const parent = frame.parent_tool_use_id;
    if (identifier(parent)) {
      if (!this.states.has(parent)) this.update(events, parent, "started");
      const text =
        typeof content === "string"
          ? content
          : blocks
              .filter((block) => block.type === "text" && typeof block.text === "string")
              .map((block) => block.text)
              .join("");
      this.message(events, parent, frame.type, text, frame.uuid ?? frame.message.id);
    }
    for (const block of blocks) {
      if (
        frame.type === "assistant" &&
        block.type === "tool_use" &&
        (block.name === "Agent" || block.name === "Task") &&
        identifier(block.id)
      ) {
        const input = record(block.input) ? block.input : {};
        if (input.run_in_background === true) this.background.add(block.id);
        if (!this.states.has(block.id))
          this.update(events, block.id, "started", input.subagent_type);
      }
      if (
        frame.type === "user" &&
        block.type === "tool_result" &&
        identifier(block.tool_use_id) &&
        this.states.has(block.tool_use_id)
      ) {
        if (block.is_error === true) this.update(events, block.tool_use_id, "failed");
        else if (!this.background.has(block.tool_use_id))
          this.update(events, block.tool_use_id, "completed");
      }
    }
    return events;
  }
}
