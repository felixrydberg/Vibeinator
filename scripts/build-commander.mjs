import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDirectory, "..");
const output = resolve(root, "apps/shell/dist");
const relativeOutput = relative(root, output);
if (relativeOutput === "" || relativeOutput.startsWith(`..${sep}`) || relativeOutput === "..") {
  throw new Error("Commander build output must stay inside the repository.");
}

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await copyFile(join(root, "apps/chat/index.html"), join(output, "index.html"));
await copyFile(join(root, "apps/shell/commander-icon.png"), join(output, "commander-icon.png"));
await copyFile(join(root, "apps/shell/commander-icon.svg"), join(output, "commander-icon.svg"));
await Bun.$`bun run build:css`.cwd(join(root, "apps/chat"));
const bundles = [
  { entry: "apps/shell/main.ts", name: "main.cjs", target: "node", format: "cjs" },
  { entry: "apps/shell/preload.ts", name: "preload.cjs", target: "node", format: "cjs" },
  { entry: "apps/shell/worker.ts", name: "worker.cjs", target: "node", format: "cjs" },
  { entry: "apps/chat/src/main.tsx", name: "renderer.js", target: "browser", format: "esm" },
];

for (const bundle of bundles) {
  const result = await Bun.build({
    entrypoints: [join(root, bundle.entry)],
    outdir: output,
    naming: bundle.name,
    target: bundle.target,
    format: bundle.format,
    packages: bundle.target === "browser" ? "bundle" : "external",
    define:
      bundle.target === "browser"
        ? { "process.env.NODE_ENV": JSON.stringify("production") }
        : undefined,
    minify: bundle.target === "browser",
  });
  if (!result.success) {
    throw new Error(
      `${bundle.entry} failed to build:\n${result.logs.map((log) => log.message).join("\n")}`,
    );
  }
}

console.log(`Built Commander desktop at ${output}`);
