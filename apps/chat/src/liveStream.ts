import type {
  CommanderEvent,
  CommanderMessagePart,
} from "../../../packages/contracts/src/commander.ts";

export type StreamPart = CommanderMessagePart | { id: null; text: string; complete: boolean };

export function createStream() {
  const start = performance.now();
  const text = new Map<string, StreamPart[]>();
  const partFor = (turnId: string, partId: string | null) => {
    const parts = text.get(turnId) ?? [];
    text.set(turnId, parts);
    const existing = parts.find((item) => item.id === partId);
    if (existing) return existing;
    const part: StreamPart =
      partId === null
        ? { id: null, text: "", complete: false }
        : { id: partId, text: "", complete: false };
    parts.push(part);
    return part;
  };

  let changed: (() => void) | undefined;
  return {
    start,
    append(event: Extract<CommanderEvent, { type: "turn.text.part" | "turn.text.delta" }>) {
      if (event.type === "turn.text.part") {
        partFor(event.turnId, event.partId).complete = event.state === "completed";
      } else {
        partFor(event.turnId, event.partId ?? null).text += event.text;
      }
      changed?.();
    },
    subscribe(render: (streams: Map<string, StreamPart[]>) => void) {
      let frame = 0;
      const paint = () => {
        frame = 0;
        render(new Map([...text].map(([id, parts]) => [id, parts.map((part) => ({ ...part }))])));
      };
      paint();
      changed = () => {
        if (!frame) frame = requestAnimationFrame(paint);
      };
      return () => {
        changed = undefined;
        cancelAnimationFrame(frame);
      };
    },
  };
}
