import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  IconAdjustmentsHorizontal,
  IconArrowUp,
  IconBrandGithub,
  IconHammer,
  IconMessage,
  IconStarFilled,
  IconX,
} from "@tabler/icons-react";
import type { GitHubIssue } from "../../../packages/contracts/src/commander.ts";
import { ActivityMark } from "./ActivityMark.tsx";
import { AsciiWaveBackground } from "./AsciiWaveBackground.tsx";
import { ModelSelector, rememberedRoute, type ModelChoice } from "./ModelSelector.tsx";
import {
  directPrompt,
  guessKind,
  issueObjective,
  issueQuery,
  related,
  suggestTier,
  tierLabels,
  withSource,
} from "./newChat.ts";
import { Planning } from "./Planning.tsx";
import { dispatch, providerIds, providerNames, type Workspace } from "./types.ts";
import { Button, Checkbox, Hint, Input, Select, Textarea, cn } from "./components/ui/controls.tsx";

const modes = [
  ["chat", "Chat", IconMessage, "Reads the project, changes nothing"],
  ["build", "Build", IconHammer, "Edits files right away"],
] as const;

export function NewChat({ app }: { app: Workspace }) {
  const project = app.project!;
  const draftKey = "new:" + project.id;
  const prompt = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [text, setText] = useState(() => app.drafts.get(draftKey) ?? "");
  const [mode, setMode] = useState<"chat" | "build">("chat");
  const [choice, setChoice] = useState<ModelChoice | null>(null);
  const [issue, setIssue] = useState<GitHubIssue | null>(null);
  const [issues, setIssues] = useState<readonly GitHubIssue[] | null>(null);
  const [issueError, setIssueError] = useState("");
  const [settings, setSettings] = useState(false);
  const [tier, setTier] = useState(0);
  const [pickedPlanners, setPlanners] = useState<readonly string[] | null>(null);
  const [plannerModels, setPlannerModels] = useState<Record<string, string>>({});
  const [pstack, setPstack] = useState(project.pstackEnabled);
  const [name, setName] = useState("");
  const [finish, setFinish] = useState("");
  const [pin, setPin] = useState("");
  const [worktree, setWorktree] = useState(false);
  useEffect(() => {
    if (!project.githubRepo) return;
    let active = true;
    let pending = true;
    const requestId = crypto.randomUUID();
    void dispatch({ type: "projects.issues", projectId: project.id }, requestId)
      .then((value) => {
        if (active && "issues" in value) setIssues(value.issues);
      })
      .catch((e) => {
        if (active) setIssueError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        pending = false;
      });
    return () => {
      active = false;
      if (pending) void window.commander.cancel(requestId).catch(() => {});
    };
  }, [project.id, project.githubRepo]);

  const remembered = rememberedRoute(app.providers.get(app.provider));
  const model = app.model || remembered.model;
  const route: ModelChoice = choice ?? {
    provider: app.provider,
    model,
    reasoningEffort: remembered.effortFor(model),
  };
  const planners =
    pickedPlanners ??
    providerIds.filter((id) => id !== "antigravity" && app.providers.get(id)?.installed);
  const planning = app.active?.type === "workflows.plan";
  const planned = mode === "build" && tier > 0;
  const note = text.trim();
  const { objective, shortened } = issue
    ? issueObjective(issue, note)
    : { objective: note, shortened: false };
  const suggested = suggestTier(objective);

  // "#" asks for issues. Otherwise the list follows whatever you type.
  const reference = issue ? null : issueQuery(text);
  // Enter would send "#42" as a message if the issues are still on their way.
  const loadingIssue = reference !== null && !!project.githubRepo && !issues && !issueError;
  const ready =
    (!!text.trim() || !!issue) &&
    !app.navigationLocked &&
    !loadingIssue &&
    (!planned || planners.length > 0);
  const issueMatches = (issues ?? []).filter((i) =>
    issue
      ? false
      : reference === null
        ? !text.trim() || related(i.title, text)
        : String(i.number).startsWith(reference) ||
          (i.title + " " + i.body).toLowerCase().includes(reference),
  );
  const rank = (id: string) => (app.unreadTasks.has(id) ? 0 : app.runningTasks.has(id) ? 1 : 2);
  const threads =
    reference !== null || issue
      ? []
      : app.tasks
          .filter((t) => t.status !== "completed" && !t.archivedAt)
          .filter((t) => !text.trim() || related(t.title, text))
          .toSorted((a, b) => rank(a.id) - rank(b.id) || b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, 3);
  const shownIssues = issueMatches.slice(0, reference === null ? 2 : 6);

  function edit(value: string) {
    app.drafts.set(draftKey, value);
    setText(value);
  }
  function pick(next: GitHubIssue) {
    setIssue(next);
    setMode("build");
    const source = (next.title + " " + next.body).toLowerCase();
    // Drop what was only typed to find the issue. A real note stays with it.
    if (reference !== null) edit(text.replace(/#[^\s#]*$/, "").trimEnd());
    else if (
      text
        .trim()
        .split(/\s+/)
        .every((w) => source.includes(w.toLowerCase()))
    )
      edit("");
    prompt.current?.focus();
  }
  function moveInList(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") prompt.current?.focus();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(list.current?.querySelectorAll("button") ?? [])];
    const next = items.indexOf(e.target as HTMLButtonElement) + (e.key === "ArrowDown" ? 1 : -1);
    (next < 0 ? prompt.current : items[next])?.focus();
  }
  async function start() {
    if (!ready) return;
    const githubIssue =
      issue && project.githubRepo ? { repo: project.githubRepo, number: issue.number } : undefined;
    // Issue bodies mention errors and failures even when they ask for a feature.
    const kind = guessKind(issue?.title ?? note);
    const task = {
      projectId: project.id,
      title: name.trim() || issue?.title.slice(0, 1000) || note.split("\n")[0]!.slice(0, 100),
      objective,
      finishCondition: finish.trim() || undefined,
      pinnedInstruction: pin.trim() || undefined,
    };
    try {
      if (planned) {
        await app.run({
          type: "workflows.plan",
          ...task,
          githubIssue,
          kind,
          tier: tier as 1 | 2 | 3 | 4,
          planners: providerIds
            .filter((id) => planners.includes(id))
            .map((id) => ({ provider: id, model: plannerModels[id]?.trim() || undefined })),
          pstack,
          useWorktrees: worktree,
        });
        app.drafts.delete(draftKey);
      } else {
        app.drafts.delete(draftKey);
        await app.startThread(
          { ...task, permissionProfile: mode === "chat" ? "read-only" : "workspace-write" },
          {
            provider: route.provider,
            ...(route.model ? { model: route.model } : {}),
            ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
          },
          mode === "build"
            ? directPrompt(kind, objective, pstack, githubIssue)
            : withSource(objective, githubIssue),
          worktree,
        );
      }
    } catch (e) {
      // Still on this screen means no thread was created, so the text stays here.
      if (prompt.current) app.drafts.set(draftKey, text);
      app.notify(String(e));
    }
  }
  const row =
    "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none";
  return (
    <section
      id="new-chat"
      className="relative isolate flex min-h-0 flex-1 flex-col overflow-y-auto px-6"
    >
      <AsciiWaveBackground />
      <div className="mx-auto mt-[18vh] w-full max-w-[680px] pb-10">
        <h1 className="px-5 pb-4 text-2xl font-semibold tracking-tight">
          {planning ? "Planning…" : "What are you working on?"}
        </h1>
        {planning ? (
          <Planning app={app} />
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void start();
            }}
          >
            <div className="rounded-2xl border border-input bg-card p-2 shadow-xs focus-within:border-ring/60">
              {issue && (
                <div
                  id="linked-issue"
                  className="mx-1 mt-1 flex w-fit max-w-full items-center gap-1.5 rounded-md bg-muted py-0.5 pr-0.5 pl-2 text-ui-sm"
                >
                  <IconBrandGithub className="size-3.5 text-muted-foreground" />
                  <span className="text-muted-foreground">#{issue.number}</span>
                  <span className="truncate">{issue.title}</span>
                  {shortened && (
                    <span className="shrink-0 text-muted-foreground">· Text shortened to fit</span>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    aria-label={"Unlink issue #" + issue.number}
                    onClick={() => {
                      setIssue(null);
                      prompt.current?.focus();
                    }}
                  >
                    <IconX />
                  </Button>
                </div>
              )}
              <Textarea
                ref={prompt}
                id="new-chat-prompt"
                aria-label="First message"
                autoFocus
                rows={2}
                maxLength={issue ? 10_000 : 20_000}
                value={text}
                onChange={(e) => edit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  const complete = reference !== null && shownIssues[0];
                  if (complete && (e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
                    e.preventDefault();
                    pick(complete);
                  } else if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void start();
                  } else if (
                    e.key === "ArrowDown" &&
                    e.currentTarget.selectionEnd === text.length &&
                    list.current
                  ) {
                    e.preventDefault();
                    list.current.querySelector("button")?.focus();
                  }
                }}
                placeholder={
                  issue
                    ? "Add a note, or start right away"
                    : mode === "chat"
                      ? "Ask " + providerNames[route.provider] + " anything, or type # for an issue"
                      : "Describe the change, or type # for an issue"
                }
                className="field-sizing-content max-h-60 min-h-16 resize-none border-0 bg-transparent text-chat shadow-none focus-visible:ring-0"
              />
              <div className="flex items-center gap-1 px-1">
                <div role="group" aria-label="Mode" className="flex rounded-lg bg-muted p-0.5">
                  {modes.map(([id, label, Icon, hint]) => (
                    <Hint key={id} label={hint}>
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-pressed={mode === id}
                        className={cn(
                          "text-muted-foreground",
                          mode === id && "bg-card text-foreground shadow-xs",
                        )}
                        onClick={() => setMode(id)}
                      >
                        <Icon />
                        {label}
                      </Button>
                    </Hint>
                  ))}
                </div>
                <Button
                  id="thread-settings"
                  size="xs"
                  variant="ghost"
                  className="text-muted-foreground"
                  aria-expanded={settings}
                  onClick={() => setSettings(!settings)}
                >
                  <IconAdjustmentsHorizontal />
                  Thread settings
                </Button>
                <Button
                  id="new-chat-send"
                  type="submit"
                  variant="default"
                  disabled={!ready}
                  aria-label={mode === "chat" ? "Send" : undefined}
                  className={cn("ml-auto rounded-full", mode === "chat" ? "size-7 p-0" : "px-3")}
                >
                  {mode === "chat" ? <IconArrowUp /> : planned ? "Start planning" : "Build"}
                </Button>
              </div>
            </div>
            <div className="flex items-center gap-1 px-2 pt-2 text-ui-sm text-muted-foreground">
              <Select
                aria-label="Project"
                value={project.id}
                disabled={app.navigationLocked}
                onChange={(e) => {
                  // Text moves along unless the other project already has its own draft.
                  const target = "new:" + e.target.value;
                  if (text && !app.drafts.get(target)) {
                    app.drafts.set(target, text);
                    app.drafts.delete(draftKey);
                  }
                  void app.selectProject(e.target.value);
                }}
                className="w-auto max-w-44 border-transparent bg-transparent hover:bg-muted"
              >
                {app.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
              <span id="mode-effect">
                {mode === "chat"
                  ? "Read-only"
                  : planned
                    ? "Plans first, edits after you choose"
                    : "Edits files right away"}
              </span>
              <div className="ml-auto">
                {planned ? (
                  <span className="px-2">
                    {planners
                      .map((id) => providerNames[id as keyof typeof providerNames])
                      .join(" + ") || "Choose a planner"}
                  </span>
                ) : (
                  <ModelSelector
                    app={app}
                    value={route}
                    onModelChange={setChoice}
                    onEffortChange={setChoice}
                  />
                )}
              </div>
            </div>
            {mode === "build" && !tier && suggested > 2 && (
              <button
                id="plan-suggestion"
                type="button"
                className="mt-1 ml-2 rounded-md px-2 py-1 text-ui-sm hover:bg-muted"
                onClick={() => {
                  setTier(suggested);
                  setSettings(true);
                }}
              >
                <span className="text-muted-foreground">This looks risky or large. </span>
                Plan it first
              </button>
            )}
            {settings && (
              <div
                id="thread-settings-panel"
                className="mt-2 grid gap-3 rounded-xl border bg-card p-3 text-ui-sm"
              >
                {mode === "build" && (
                  <div className="grid gap-2 border-b pb-3">
                    <label className="flex items-center gap-3">
                      <span className="w-20">Planning</span>
                      <input
                        type="range"
                        min={0}
                        max={4}
                        value={tier}
                        aria-valuetext={tierLabels[tier]}
                        onChange={(e) => setTier(Number(e.target.value))}
                        className="w-36"
                      />
                      {tierLabels[tier]}
                    </label>
                    {tier > 0 &&
                      providerIds.map((id) => (
                        <div key={id} className="grid grid-cols-[120px_1fr] items-center pl-[92px]">
                          <label className="flex items-center gap-2">
                            <Checkbox
                              aria-label={providerNames[id] + " planner"}
                              checked={planners.includes(id)}
                              onCheckedChange={(on) =>
                                setPlanners(
                                  on ? [...planners, id] : planners.filter((p) => p !== id),
                                )
                              }
                            />
                            {providerNames[id]}
                          </label>
                          <Input
                            aria-label={providerNames[id] + " planner model"}
                            list={"models-" + id}
                            placeholder="Default model"
                            maxLength={128}
                            disabled={!planners.includes(id)}
                            value={plannerModels[id] ?? ""}
                            onChange={(e) =>
                              setPlannerModels({ ...plannerModels, [id]: e.target.value })
                            }
                          />
                        </div>
                      ))}
                    <label className="flex items-center gap-2 pl-[92px]">
                      <Checkbox checked={pstack} onCheckedChange={(on) => setPstack(on)} />
                      Use pstack guidance when available
                    </label>
                  </div>
                )}
                {(
                  [
                    ["Name", name, setName, "Uses the first line", 1000],
                    ["Pinned", pin, setPin, "Instruction sent with every turn", 8000],
                    ["Finish when", finish, setFinish, "Finish condition", 10_000],
                  ] as const
                ).map(([label, value, set, placeholder, max]) => (
                  <label key={label} className="grid grid-cols-[80px_1fr] items-center gap-3">
                    {label}
                    <Input
                      placeholder={placeholder}
                      value={value}
                      maxLength={max}
                      onChange={(e) => set(e.target.value)}
                    />
                  </label>
                ))}
                <label className="flex items-center gap-2 pl-[92px]">
                  <Checkbox checked={worktree} onCheckedChange={(on) => setWorktree(on)} />
                  Use an isolated Git worktree from committed files
                </label>
              </div>
            )}
          </form>
        )}
        {!planning && (threads.length > 0 || shownIssues.length > 0) && (
          <div
            ref={list}
            id="quick-options"
            className="mt-5 rounded-lg bg-background/75 text-ui-sm"
            onKeyDown={moveInList}
          >
            <h2 className="px-2 pb-1 text-xs font-medium text-muted-foreground">
              {reference !== null
                ? "Open issues"
                : text.trim()
                  ? "You may already have this"
                  : "Pick up"}
            </h2>
            {threads.map((t) => (
              <button
                key={t.id}
                type="button"
                disabled={app.navigationLocked}
                onClick={() => void app.selectTask(t.id)}
                className={row}
              >
                <span className="grid size-[18px] shrink-0 place-items-center text-muted-foreground">
                  {app.runningTasks.has(t.id) ? (
                    <ActivityMark />
                  ) : app.unreadTasks.has(t.id) ? (
                    <IconStarFilled className="size-3.5 text-blue-500 dark:text-blue-400" />
                  ) : (
                    <IconMessage className="size-3.5" />
                  )}
                </span>
                <span className="truncate">{t.title}</span>
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {app.runningTasks.has(t.id)
                    ? "Working"
                    : app.unreadTasks.has(t.id)
                      ? "New reply"
                      : "Continue"}
                </span>
              </button>
            ))}
            {shownIssues.map((i, index) => (
              <button
                key={i.number}
                type="button"
                onClick={() => pick(i)}
                className={cn(row, reference !== null && index === 0 && "bg-muted")}
              >
                <span className="grid size-[18px] shrink-0 place-items-center text-muted-foreground">
                  <IconBrandGithub className="size-3.5" />
                </span>
                <span className="truncate">{i.title}</span>
                <span className="ml-auto shrink-0 text-muted-foreground">Issue #{i.number}</span>
              </button>
            ))}
          </div>
        )}
        {reference !== null && !shownIssues.length && (
          <p role="status" className="mt-5 px-2 text-ui-sm text-muted-foreground">
            {!project.githubRepo
              ? "To pick issues here, right-click the project, choose Configure project and link a GitHub repository."
              : issueError || (issues ? "No matching open issues" : "Loading open issues…")}
          </p>
        )}
      </div>
    </section>
  );
}
