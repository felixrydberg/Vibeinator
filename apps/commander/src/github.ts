import { parseGitHubRepo, type GitHubIssue } from "../../../packages/contracts/src/commander.ts";
import { redactProviderCredentials } from "../../../packages/shared/src/providerCredentials.ts";
import { runCommand } from "./providers/index.ts";

export async function listGitHubIssues(
  repo: string,
  home: string,
  projectRoot: string,
  signal?: AbortSignal,
): Promise<GitHubIssue[]> {
  const name = parseGitHubRepo(repo);
  const result = await runCommand(
    "gh",
    [
      "issue",
      "list",
      "--repo",
      "github.com/" + name,
      "--state",
      "open",
      "--limit",
      "200",
      "--json",
      "number,title,body",
    ],
    home,
    16 * 1024 * 1024,
    { signal, excludedDirectories: [projectRoot] },
  );
  if (result.error || result.status !== 0) throw Error("GitHub CLI failed");
  const rows: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(rows) || rows.length > 200) throw Error("Invalid issue list");
  return rows.map((row: unknown) => {
    if (
      !row ||
      typeof row !== "object" ||
      !("number" in row) ||
      typeof row.number !== "number" ||
      !Number.isSafeInteger(row.number) ||
      row.number < 1 ||
      !("title" in row) ||
      typeof row.title !== "string" ||
      !row.title.trim() ||
      !("body" in row) ||
      typeof row.body !== "string"
    )
      throw Error("Invalid GitHub issue");
    return {
      number: row.number,
      title: redactProviderCredentials(row.title),
      body: redactProviderCredentials(row.body),
    };
  });
}
