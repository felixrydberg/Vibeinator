import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PINNED_TLA_VERSION = "1.7.4";
const PINNED_TLA_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const PINNED_TLA_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..", "..", "..", "..");

function parseCliArgs(argv) {
  let specPath = join(scriptDir, "CommanderTurnLifecycle.tla");
  let configPath = join(scriptDir, "CommanderTurnLifecycle.cfg");
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--spec" && argv[i + 1]) {
      specPath = resolve(argv[++i]);
    } else if (arg === "--config" && argv[i + 1]) {
      configPath = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { specPath, configPath };
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function resolveJavaBinary() {
  if (process.env.JAVA) return process.env.JAVA;
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Java\\jdk-24\\bin\\java.exe",
      "C:\\Program Files\\Java\\jdk-21\\bin\\java.exe",
      "C:\\Program Files\\Java\\jdk-17\\bin\\java.exe",
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "java";
}

function resolveTlaJar() {
  const jarPath = process.env.TLA2TOOLS
    ? resolve(process.env.TLA2TOOLS)
    : join(repoRoot, ".tools", `tla2tools-${PINNED_TLA_VERSION}.jar`);
  if (!existsSync(jarPath)) {
    console.error(
      `Missing pinned tla2tools.jar v${PINNED_TLA_VERSION} at ${jarPath}.\n` +
        `Download from: ${PINNED_TLA_URL}\n` +
        `Expected SHA-256: ${PINNED_TLA_SHA256}\n` +
        `Or set TLA2TOOLS to a local copy of tla2tools.jar v${PINNED_TLA_VERSION}.`,
    );
    process.exit(2);
  }
  const actualHash = sha256File(jarPath);
  if (actualHash !== PINNED_TLA_SHA256) {
    console.error(
      `Checksum mismatch for ${jarPath}.\n` +
        `Expected: ${PINNED_TLA_SHA256}\n` +
        `Actual:   ${actualHash}`,
    );
    process.exit(2);
  }
  return jarPath;
}

const { specPath, configPath } = parseCliArgs(process.argv.slice(2));
const javaBin = resolveJavaBinary();
const tlaJar = resolveTlaJar();
const workDir = mkdtempSync(join(tmpdir(), "commander-tlc-"));
const metaDir = join(workDir, "meta");
const javaTmp = join(workDir, "tmp");
mkdirSync(javaTmp, { recursive: true });

try {
  execFileSync(
    javaBin,
    [
      "-XX:+UseParallelGC",
      `-Djava.io.tmpdir=${javaTmp}`,
      `-DTLA-Library=${dirname(specPath)}`,
      "-Dstdout.encoding=UTF-8",
      "-Dstderr.encoding=UTF-8",
      "-cp",
      tlaJar,
      "tlc2.TLC",
      "-workers",
      "1",
      "-fp",
      "0",
      "-lncheck",
      "final",
      "-metadir",
      metaDir,
      "-config",
      configPath,
      specPath,
    ],
    {
      cwd: workDir,
      stdio: "inherit",
    },
  );
} catch (error) {
  const status = typeof error?.status === "number" ? error.status : 2;
  process.exit(status);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
