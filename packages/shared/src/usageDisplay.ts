export function sidebarQuota<T extends { label: string }>(windows: readonly T[]): T | undefined {
  // Keep provider order among model groups with the same window duration.
  return (
    windows.find(({ label }) => /\b(session|5\s*h|(?:5|five)[ -]?hours?)\b/i.test(label)) ??
    windows.find(({ label }) => !/\b(weekly|7 days|credits)\b/i.test(label)) ??
    windows.find(({ label }) => /\b(weekly|7 days)\b/i.test(label)) ??
    windows[0]
  );
}

const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
export function remainingQuota(window: {
  remainingPercent?: number;
  remaining?: number;
  limit?: number;
}): string {
  const values: string[] = [];
  if (window.remainingPercent !== undefined)
    values.push(amount.format(window.remainingPercent) + "%");
  if (window.remaining !== undefined)
    values.push(
      amount.format(window.remaining) +
        (window.limit === undefined ? "" : " of " + amount.format(window.limit)),
    );
  return values.join(" · ") + " left";
}

export function quotaCountdown(resetsAt: string, now = Date.now()): string {
  const seconds = Math.ceil((Date.parse(resetsAt) - now) / 1000);
  if (seconds <= 0) return "Reset time passed · refresh for current quota";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  const time = days
    ? `${days}d ${hours}h`
    : hours
      ? `${hours}h ${minutes}m`
      : minutes
        ? `${minutes}m ${seconds % 60}s`
        : `${seconds}s`;
  return "Resets in " + time;
}

export function chatTokenText(usage: {
  totalTokens: number | null;
  reportedTurns: number;
  turnCount: number;
}): string {
  if (usage.totalTokens === null) return "Token count unavailable";
  const count = amount.format(usage.totalTokens) + (usage.totalTokens === 1 ? " token" : " tokens");
  return usage.reportedTurns === usage.turnCount
    ? count
    : count + " · " + usage.reportedTurns + "/" + usage.turnCount + " turns";
}

const tokenNames: Record<string, string> = {
  inputTokens: "input",
  outputTokens: "output",
  cachedInputTokens: "cached input",
  thinkingTokens: "thinking",
  totalTokens: "total",
};
export function recordedTokenText(totals: object): string {
  return Object.entries(totals)
    .filter(([key, value]) => Object.hasOwn(tokenNames, key) && typeof value === "number")
    .map(([key, value]) => amount.format(value) + " " + tokenNames[key])
    .join(" · ");
}
