import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  CommanderArtifactKind,
  CommanderDecisionRow,
} from "../../../packages/contracts/src/commander.ts";
import { redactProviderCredentials } from "../../../packages/shared/src/providerCredentials.ts";

export type DiscoveredArtifact = {
  readonly kind: CommanderArtifactKind;
  readonly pathOrUrl: string;
  readonly label: string;
  readonly source: "activity" | "workspace" | "output";
};

const SCREENSHOT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov"]);
const TRACE_EXTS = new Set([".trace", ".har"]);
const PR_URL_PATTERN =
  /https:\/\/(?:github\.com|gitlab\.com)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(?:pull|merge_requests)\/\d+/gu;
const FILE_TOKEN_PATTERN =
  /(?:[A-Za-z0-9_./\\-]+\.(?:png|jpg|jpeg|webp|mp4|webm|mov|trace|har|tsv))/gu;

function isInsideRoot(rootDir: string, candidate: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function classifyPath(filePath: string): CommanderArtifactKind | null {
  const name = basename(filePath).toLowerCase();
  if (name === "decisions.tsv") return "decision-log";
  const ext = extname(name);
  if (SCREENSHOT_EXTS.has(ext)) return "screenshot";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (TRACE_EXTS.has(ext) || (ext === ".zip" && name.includes("trace"))) return "trace";
  return null;
}

function scanWorkspaceArtifacts(executionRoot: string): DiscoveredArtifact[] {
  const discovered: DiscoveredArtifact[] = [];
  const root = resolve(executionRoot);
  if (!existsSync(root)) return discovered;

  const candidateDirs = [
    root,
    join(root, "docs"),
    join(root, "evidence"),
    join(root, "screenshots"),
    join(root, ".audit"),
  ];
  const seen = new Set<string>();
  for (const dir of candidateDirs) {
    if (!existsSync(dir) || !isInsideRoot(root, dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = resolve(dir, entry.name);
      if (seen.has(fullPath) || !isInsideRoot(root, fullPath)) continue;
      const kind = classifyPath(fullPath);
      if (!kind) continue;
      seen.add(fullPath);
      const rel = relative(root, fullPath).replaceAll("\\", "/");
      discovered.push({
        kind,
        pathOrUrl: fullPath,
        label: rel,
        source: "workspace",
      });
      if (discovered.length >= 50) return discovered;
    }
  }
  return discovered;
}

export function collectTurnArtifacts(
  executionRoot: string,
  assistantText: string,
  activityTargets: readonly string[] = [],
): DiscoveredArtifact[] {
  const root = resolve(executionRoot);
  const results: DiscoveredArtifact[] = [];
  const seen = new Set<string>();
  const add = (item: DiscoveredArtifact) => {
    const key = `${item.kind}:${item.pathOrUrl}`;
    if (seen.has(key) || results.length >= 60) return;
    seen.add(key);
    results.push(item);
  };

  for (const target of activityTargets) {
    const full = isAbsolute(target) ? resolve(target) : resolve(root, target);
    if (!isInsideRoot(root, full) || !existsSync(full)) continue;
    const kind = classifyPath(full) ?? "file";
    add({
      kind,
      pathOrUrl: full,
      label: relative(root, full).replaceAll("\\", "/"),
      source: "activity",
    });
  }

  for (const match of assistantText.matchAll(PR_URL_PATTERN)) {
    const url = match[0];
    add({ kind: "pr-link", pathOrUrl: url, label: url, source: "output" });
  }

  for (const match of assistantText.matchAll(FILE_TOKEN_PATTERN)) {
    const raw = match[0];
    const full = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
    if (!isInsideRoot(root, full) || !existsSync(full)) continue;
    const kind = classifyPath(full);
    if (!kind) continue;
    add({
      kind,
      pathOrUrl: full,
      label: relative(root, full).replaceAll("\\", "/"),
      source: "output",
    });
  }

  for (const item of scanWorkspaceArtifacts(root)) {
    add(item);
  }
  return results;
}

export function readDecisionLog(executionRoot: string): {
  sourcePath: string | null;
  decisions: CommanderDecisionRow[];
} {
  const root = resolve(executionRoot);
  const candidates = [join(root, "decisions.tsv"), join(root, "docs", "decisions.tsv")];
  const found = candidates.find(
    (candidate) => isInsideRoot(root, candidate) && existsSync(candidate),
  );
  if (!found) return { sourcePath: null, decisions: [] };

  let raw = "";
  try {
    raw = readFileSync(found, "utf8");
  } catch {
    return { sourcePath: found, decisions: [] };
  }
  const lines = raw.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length <= 1) return { sourcePath: found, decisions: [] };

  const decisions: CommanderDecisionRow[] = [];
  for (const line of lines.slice(1).slice(-200)) {
    const cells = line.split("\t").map((cell) => redactProviderCredentials(cell.trim()));
    decisions.push({
      ts: cells[0] ?? "",
      phase: cells[1] ?? "",
      decision: cells[2] ?? "",
      why: cells[3] ?? "",
      evidence: cells[4] ?? "",
      result: cells[5] ?? "",
    });
  }
  return { sourcePath: found, decisions };
}
