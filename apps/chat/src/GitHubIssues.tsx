import { useEffect, useState } from "react";
import type {
  CommanderProject,
  GitHubIssue,
  GitHubIssueRef,
} from "../../../packages/contracts/src/commander.ts";
import { dispatch, type Workspace } from "./types.ts";
import { Button, Input } from "./components/ui/controls.tsx";

export function GitHubIssues({
  app,
  project,
  onPick,
  selected,
  onClear,
}: {
  selected?: GitHubIssueRef;
  onClear: () => void;
  app: Workspace;
  project: CommanderProject;
  onPick: (issue: GitHubIssue) => void;
}) {
  const { id, githubRepo } = project;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(githubRepo ?? "");
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const error = editing ? saveError : loadError;
  const [issues, setIssues] = useState<readonly GitHubIssue[] | null>(null);
  const [revision, reload] = useState(0);
  const [query, setQuery] = useState("");
  const picked = issues?.find((issue) => issue.number === selected?.number);
  useEffect(() => {
    if (!githubRepo) return;
    let active = true;
    const requestId = crypto.randomUUID();
    let pending = true;
    setIssues(null);
    setLoadError("");
    void dispatch({ type: "projects.issues", projectId: id }, requestId)
      .then((value) => {
        if (!active) return;
        if (!("issues" in value) || value.githubRepo !== githubRepo)
          throw Error("Repository changed. Reopen this dialog.");
        setIssues(value.issues);
      })
      .catch((e) => {
        if (active) setLoadError(String(e));
      })
      .finally(() => {
        pending = false;
      });
    return () => {
      active = false;
      if (pending) void window.commander.cancel(requestId).catch(() => {});
    };
  }, [id, githubRepo, revision]);
  async function save(repo: string) {
    try {
      await app.run({ type: "projects.update", projectId: id, githubRepo: repo });
      if (repo !== githubRepo) onClear();
      setEditing(false);
    } catch (e) {
      setSaveError(String(e));
    }
  }
  const term = query.trim().toLowerCase();
  const matches = selected
    ? []
    : issues?.filter(
        (issue) =>
          !term ||
          ("#" + issue.number).includes(term) ||
          issue.title.toLowerCase().includes(term) ||
          issue.body.toLowerCase().includes(term),
      );
  return (
    <div className="grid min-w-0 gap-1">
      {editing ? (
        <div className="flex items-center gap-1">
          <Input
            aria-label="GitHub repository"
            placeholder="owner/repository or GitHub URL"
            maxLength={180}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (draft.trim()) void save(draft.trim());
              }
            }}
          />
          <Button disabled={!draft.trim()} onClick={() => void save(draft.trim())}>
            Save
          </Button>
          {githubRepo && (
            <Button variant="ghost" onClick={() => void save("")}>
              Unlink
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => {
              setEditing(false);
              setDraft(githubRepo ?? "");
            }}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex min-w-0 items-center gap-1">
          {githubRepo && (
            <span className="mr-auto truncate" title={githubRepo}>
              GitHub · {githubRepo}
            </span>
          )}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setSaveError("");
              setEditing(true);
            }}
          >
            {githubRepo ? "Change" : "Link GitHub repository"}
          </Button>
          {githubRepo && (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                reload((n) => n + 1);
              }}
            >
              Refresh
            </Button>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {githubRepo &&
        !editing &&
        (selected ? (
          <div className="flex items-center gap-2">
            <span className="truncate">
              Linked #{selected.number}
              {picked && (picked.body.length > 20000 || picked.title.length > 1000)
                ? " · Text shortened to fit thread limits"
                : ""}
            </span>
            <Button size="xs" onClick={onClear}>
              Choose another
            </Button>
          </div>
        ) : error ? null : !issues ? (
          <span role="status">Loading open issues…</span>
        ) : !issues.length ? (
          <span>No open issues</span>
        ) : (
          <>
            <Input
              type="search"
              aria-label="Search open issues"
              placeholder="Search open issues by number, title or description"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.preventDefault();
              }}
            />
            {issues.length === 200 && <span>Showing the latest 200 open issues</span>}
            <div className="max-h-28 min-w-0 overflow-y-auto">
              {matches?.length ? (
                matches.map((issue) => (
                  <Button
                    key={issue.number}
                    variant="ghost"
                    className="w-full justify-start"
                    title={issue.title}
                    onClick={() => onPick(issue)}
                  >
                    <span className="text-muted-foreground">#{issue.number}</span>
                    <span className="truncate">{issue.title}</span>
                  </Button>
                ))
              ) : (
                <span>No matching issues</span>
              )}
            </div>
          </>
        ))}
    </div>
  );
}
