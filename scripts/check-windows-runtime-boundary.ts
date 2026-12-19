import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

const scopedRoots = ["apps/commander/src", "apps/chat", "apps/shell", "packages/contracts/src"];
const windowPolicyRoots = ["packages/shared/src"];
const unsafeDirectDependencies = new Set(["tree-kill"]);
const RAW_PROCESS_LAUNCH =
  /(?<![\w.$])(?:node)?(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(/i;

function walk(relativeRoot: string): string[] {
  const absoluteRoot = path.join(repoRoot, relativeRoot);
  if (!fs.existsSync(absoluteRoot)) return [];
  return fs.readdirSync(absoluteRoot, { withFileTypes: true }).flatMap((entry) => {
    const relativePath = path.posix.join(relativeRoot.replaceAll("\\", "/"), entry.name);
    if (entry.isDirectory())
      return ["dist", "node_modules"].includes(entry.name) ? [] : walk(relativePath);
    return SOURCE_EXTENSIONS.has(path.extname(entry.name)) ? [relativePath] : [];
  });
}

function isTestOrFixture(file: string): boolean {
  return (
    /(?:^|\/)(?:__tests__|fixtures|testing)(?:\/|$)/.test(file) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
  );
}

/**
 * Comment-only lines never count as a hit: a banned token written in prose is
 * not a code path, and platform comments legitimately name `taskkill`.
 */
function withoutCommentLines(source: string): string {
  return source
    .split("\n")
    .filter((line) => {
      const trimmed = line.trimStart();
      return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
    })
    .join("\n");
}

/** Parenthesis balance of one line, used to read a multi-line launch statement. */
function parenDelta(line: string): number {
  let delta = 0;
  for (const char of line) {
    if (char === "(") delta += 1;
    else if (char === ")") delta -= 1;
  }
  return delta;
}

/**
 * The launch statement starting at `start`, extended until its parentheses
 * balance. The options object — where `windowsHide` lives — usually spans
 * several lines, so a single-line test would never see it.
 */
function launchStatement(lines: readonly string[], start: number): string {
  let depth = 0;
  const statement: string[] = [];
  const end = Math.min(lines.length, start + 40);
  for (let index = start; index < end; index += 1) {
    const line = lines.at(index);
    if (line === undefined) break;
    statement.push(line);
    depth += parenDelta(line);
    if (depth <= 0) break;
  }
  return statement.join("\n");
}

/** Workspace `package.json` files, excluding anything below `node_modules`. */
function workspaceManifests(dir: string, depth: number): string[] {
  if (depth > 3) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
      return workspaceManifests(path.join(dir, entry.name), depth + 1);
    }
    if (entry.name !== "package.json") return [];
    const relative = path.relative(repoRoot, path.join(dir, entry.name)).replaceAll("\\", "/");
    return [relative];
  });
}

const files = [...new Set(scopedRoots.flatMap(walk))]
  .filter((file) => !isTestOrFixture(file))
  .toSorted();

const violations: string[] = [];
const report = (file: string, rule: string) => violations.push(`${file}: ${rule}`);

for (const file of files) {
  const source = withoutCommentLines(fs.readFileSync(path.join(repoRoot, file), "utf8"));
  const runtimeSource = source.replace(/import\s+type\s+[^;]+;/g, "");
  if (/["'](?:node:)?child_process["']|\bprocess\.kill\s*\(/.test(runtimeSource)) {
    report(file, "Use the shared process runtime for child creation and teardown");
  }
  if (
    /\b(?:windowsHide|windowsVerbatimArguments|taskkill|where\.exe|cmd\.exe|prepareWindowsSafeProcess|resolveWindowsComSpec|resolveWindowsWslExe)\b|\bshell\s*:\s*true/i.test(
      runtimeSource,
    )
  ) {
    report(file, "Keep Windows executable, argument and window policy in packages/shared");
  }
}

const windowPolicyFiles = windowPolicyRoots
  .flatMap(walk)
  .filter((file) => !isTestOrFixture(file))
  .toSorted();

for (const file of windowPolicyFiles) {
  const lines = fs.readFileSync(path.join(repoRoot, file), "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!RAW_PROCESS_LAUNCH.test(line)) return;
    if (/\bwindowsHide\b/.test(launchStatement(lines, index))) return;
    report(file, `line ${index + 1} launches a process without windowsHide`);
  });
}

const manifests = workspaceManifests(repoRoot, 0);
for (const manifest of manifests) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, manifest), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const sections = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const;
  for (const section of sections) {
    for (const dependency of Object.keys(pkg[section] ?? {})) {
      if (unsafeDirectDependencies.has(dependency)) {
        report(manifest, `${dependency} runs Windows process commands outside processRuntime`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error("Windows runtime boundary violations:");
  for (const violation of violations) console.error(`- ${violation}`);
  process.exitCode = 1;
} else {
  console.log(
    `Windows runtime boundary verified across ${files.length} application source files, ` +
      `${windowPolicyFiles.length} shared files, ` +
      `and ${manifests.length} workspace manifests.`,
  );
}
