import type { CommanderProviderUsage } from "../../../packages/contracts/src/commander.ts";
import { remainingQuota } from "../../../packages/shared/src/usageDisplay.ts";

type Window = CommanderProviderUsage["windows"][number];

export function quotaLabel(label: string) {
  return label
    .replace(/^Gemini Models\s*·?\s*/i, "Gemini · ")
    .replace(/^Claude and GPT models\s*·?\s*/i, "Claude & GPT · ")
    .replace(/Weekly Limit Remaining(?:\s*·\s*weekly)?$/i, "Weekly")
    .replace(/Five Hour Limit Remaining(?:\s*·\s*5h)?$/i, "5h");
}

export function modelWindows(usage: CommanderProviderUsage, model: string) {
  const { windows } = usage;
  if (usage.provider !== "antigravity") return windows;
  const family = model.match(/gemini|claude|gpt/i)?.[0];
  const grouped = windows.filter((w) => /gemini|claude|gpt/i.test(w.label));
  if (!grouped.length) return windows;
  const selected = family ?? grouped[0]!.label.match(/gemini|claude|gpt/i)![0];
  return grouped.filter((w) => w.label.toLowerCase().includes(selected.toLowerCase()));
}

export function compactQuota(window: Window) {
  return window.remainingPercent === undefined
    ? remainingQuota(window)
    : Math.round(window.remainingPercent) + "% left";
}

export function ringColor(percent: number) {
  return percent < 10 ? "text-red-500" : percent < 25 ? "text-amber-500" : "";
}
