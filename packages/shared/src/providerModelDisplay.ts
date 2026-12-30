export function providerModelLabel(model: string, effort?: string): string {
  const trimmed = model.trim();
  const slug =
    effort && trimmed.toLowerCase().endsWith(`-${effort.toLowerCase()}`)
      ? trimmed.slice(0, -effort.length - 1)
      : trimmed;
  // The minor version is short, which keeps an eight digit date from being read as one.
  const claudeModel = /^claude-([a-z0-9]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/iu.exec(slug);
  if (claudeModel) {
    const [, family, major, minor] = claudeModel;
    return `Claude ${titleWords(family!)} ${major}${minor ? `.${minor}` : ""}`;
  }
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
