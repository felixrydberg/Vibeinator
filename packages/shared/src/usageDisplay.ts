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
const compactAmount = new Intl.NumberFormat(undefined, {
  notation: "compact",
  maximumFractionDigits: 1,
});

type ChatTokenUsage = {
  totalTokens: number | null;
  reportedTurns: number;
  turnCount: number;
  input: { tokens: number | null; reportedTurns: number };
  output: { tokens: number | null; reportedTurns: number };
  cachedInput: { tokens: number | null; reportedTurns: number };
  outputRate: { tokensPerSecond: number; measuredTurns: number } | null;
};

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

export function cacheHitPercent(usage: ChatTokenUsage): number | null {
  if (
    usage.turnCount === 0 ||
    usage.input.tokens === null ||
    usage.input.reportedTurns !== usage.turnCount ||
    usage.cachedInput.tokens === null ||
    usage.cachedInput.reportedTurns !== usage.turnCount ||
    usage.input.tokens <= 0 ||
    usage.cachedInput.tokens > usage.input.tokens
  ) {
    return null;
  }
  return (usage.cachedInput.tokens / usage.input.tokens) * 100;
}

export function chatTokenText(usage: ChatTokenUsage): string {
  if (usage.totalTokens === null) return "Token count unavailable";
  const count = amount.format(usage.totalTokens) + (usage.totalTokens === 1 ? " token" : " tokens");
  const metrics = [
    usage.input.tokens === null ? null : `${amount.format(usage.input.tokens)} input`,
    usage.output.tokens === null ? null : `${amount.format(usage.output.tokens)} output`,
  ].filter((value): value is string => value !== null);
  if (usage.cachedInput.tokens !== null) {
    metrics.push(
      usage.input.tokens !== null &&
        usage.cachedInput.reportedTurns === usage.input.reportedTurns &&
        usage.cachedInput.tokens <= usage.input.tokens
        ? `${amount.format(usage.cachedInput.tokens)} cached · ${amount.format(usage.input.tokens - usage.cachedInput.tokens)} uncached input`
        : `${amount.format(usage.cachedInput.tokens)} cached input (${usage.cachedInput.reportedTurns}/${usage.turnCount} turns)`,
    );
  }
  if (usage.outputRate) {
    const turnLabel = usage.outputRate.measuredTurns === 1 ? "turn" : "turns";
    metrics.push(
      `${amount.format(usage.outputRate.tokensPerSecond)} output tok/s turn avg (${usage.outputRate.measuredTurns} ${turnLabel})`,
    );
  }
  return [
    count,
    ...metrics,
    usage.reportedTurns === usage.turnCount
      ? null
      : usage.reportedTurns + "/" + usage.turnCount + " turns",
  ]
    .filter((value): value is string => value !== null)
    .join(" · ");
}

export function chatTokenSummary(usage: ChatTokenUsage): string {
  if (usage.totalTokens === null) return "Token usage unavailable";
  const total = `${compactAmount.format(usage.totalTokens).replace(/K$/u, "k")} tok`;
  const cacheHit = cacheHitPercent(usage);
  return cacheHit === null ? total : `${total} · Cache hit ${Math.round(cacheHit)}%`;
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
