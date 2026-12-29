export function providerModelLabel(model: string, effort?: string): string {
  const trimmed = model.trim();
  const slug =
    effort && trimmed.toLowerCase().endsWith(`-${effort.toLowerCase()}`)
      ? trimmed.slice(0, -effort.length - 1)
      : trimmed;
  const claudeModel = /^claude-([a-z0-9]+)-(\d+)-(\d+)(?:-\d{8})?$/iu.exec(slug);
  if (claudeModel)
    return `Claude ${titleWords(claudeModel[1]!)} ${claudeModel[2]}.${claudeModel[3]}`;
  const gptModel = /^gpt-(\d+)(?:-(\d+))?(?:-(.*))?$/iu.exec(slug);
  if (gptModel)
    return `GPT-${gptModel[1]}${gptModel[2] ? `.${gptModel[2]}` : ""}${gptModel[3] ? ` ${titleWords(gptModel[3])}` : ""}`;
  return titleWords(slug.replace(/[-_/]+/gu, " "));
}

export function providerEffortLabel(effort: string): string {
  const normalized = effort.toLowerCase();
  return normalized === "xhigh" ? "Extra high" : titleWords(normalized);
}

function titleWords(value: string): string {
  return value
    .split(/\s+/u)
    .filter(Boolean)
    .map((word) => (word.toLowerCase() === "gpt" ? "GPT" : word[0]!.toUpperCase() + word.slice(1)))
    .join(" ");
}
