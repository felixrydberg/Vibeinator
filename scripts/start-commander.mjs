import electron from "electron";
import { spawnProcess } from "../packages/shared/src/processRuntime.ts";

const child = spawnProcess(electron, process.argv.slice(2), {
  showWindow: true,
  stdio: "inherit",
});

let closed = false;
let spawnFailed = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGUSR2"]) {
  process.once(signal, () => {
    if (!closed) child.kill(signal);
  });
}

child.once("error", (error) => {
  spawnFailed = true;
  process.stderr.write(`Commander could not start: ${error.message}\n`);
  process.exitCode = 1;
});

child.once("close", (code, signal) => {
  closed = true;
  process.exitCode = code ?? (signal || spawnFailed ? 1 : 0);
});
