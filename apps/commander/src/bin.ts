#!/usr/bin/env node
import type {
  CommanderProviderUsage,
  CommanderTaskOverview,
} from "../../../packages/contracts/src/commander.ts";
import { stripVTControlCharacters } from "node:util";
import {
  chatTokenText,
  remainingQuota,
  quotaCountdown,
  recordedTokenText,
} from "../../../packages/shared/src/usageDisplay.ts";
import { inspectProcess } from "../../../packages/shared/src/commanderProcessTree.ts";
import { parseCliInput } from "./cli.ts";
import { openCommander } from "./dispatcher.ts";
import { importLegacy, openStore, transaction } from "./storage/store.ts";

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.reject(new Error("Provide prompt text as arguments or pipe it through stdin."));
  }
  return new Promise((resolve, reject) => {
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      text += chunk;
    });
    process.stdin.once("error", reject);
    process.stdin.once("end", () => resolve(text));
  });
}

function printEvent(
  event: { type: string; turnId?: string; text?: string; status?: string },
  json: boolean,
): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ event })}\n`);
    return;
  }
  if (event.type === "turn.prepared") {
    process.stderr.write(`Turn ${event.turnId ?? ""} prepared.\n`);
  } else if (event.type === "turn.text.delta") {
    process.stdout.write(event.text ?? "");
  } else if (event.type === "turn.status" && event.status) {
    process.stderr.write(`Provider status: ${event.status}.\n`);
  } else if (event.type === "turn.recovered") {
    process.stderr.write(`Recovered turn ${event.turnId ?? ""}; delivery requires review.\n`);
  }
}

function printUsage(usage: CommanderProviderUsage): void {
  const lines = [`${usage.provider} quota · ${usage.source} · ${usage.observedAt}`];
  if (usage.message) lines.push(usage.message);
  for (const window of usage.windows) {
    const reset = window.resetsAt
      ? ` · ${quotaCountdown(window.resetsAt)} (${window.resetsAt})`
      : "";
    lines.push(`${window.label}  ${remainingQuota(window)}${reset}`);
  }
  const tokens = recordedTokenText(usage.recordedTotals);
  if (tokens) lines.push("Recorded tokens · " + tokens);
  process.stdout.write(lines.join("\n") + "\n");
}

function printOverview({ git, subagents, truncated }: CommanderTaskOverview): void {
  const lines: string[] = [];
  if (git.available) {
    lines.push(
      `Git · ${git.branch ?? "Detached HEAD"} · Changed files · ${git.files.length}${git.truncated ? "+" : ""}`,
    );
    for (const { path, added, removed, untracked } of git.files) {
      const stats = untracked ? "untracked" : added === null ? "binary" : `+${added} -${removed}`;
      lines.push(`  ${stats}  ${path}`);
    }
  } else lines.push("Git unavailable");
  lines.push(`Recorded subagents · ${subagents.length}${truncated ? " (recent events only)" : ""}`);
  for (const agent of subagents) {
    lines.push(`  ${agent.provider} · ${agent.name ?? agent.id} · ${agent.state}`);
  }
  process.stdout.write(stripVTControlCharacters(lines.join("\n")) + "\n");
}

function printResult(result: unknown, json: boolean): void {
  const output = JSON.stringify(result, null, json ? undefined : 2);
  process.stdout.write(`${output}\n`);
}

function printWorkflowText(value: unknown, command: string): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as {
    task?: { id?: unknown };
    workflow?: {
      activeTaskId?: unknown;
      phase?: unknown;
      plans?: unknown;
    };
  };
  if (!record.task || !record.workflow || !Array.isArray(record.workflow.plans)) return false;
  const taskId =
    typeof record.task.id === "string"
      ? record.task.id
      : typeof record.workflow.activeTaskId === "string"
        ? record.workflow.activeTaskId
        : "unknown";
  const phase = typeof record.workflow.phase === "string" ? record.workflow.phase : "unknown";
  const planTurns = record.workflow.plans.map((plan) => {
    if (typeof plan !== "object" || plan === null || Array.isArray(plan)) return "unknown";
    const item = plan as { provider?: unknown; turnId?: unknown };
    const provider = typeof item.provider === "string" ? item.provider : "provider";
    const turnId = typeof item.turnId === "string" ? item.turnId : "pending";
    return `${provider}=${turnId}`;
  });
  const lines = [`Workflow ${command} · task ${taskId} · phase ${phase}`];
  if (planTurns.length > 0) lines.push(`Plan turns: ${planTurns.join(", ")}`);
  lines.push(
    command === "workflows.implement"
      ? "Workspace writes: explicitly authorized for this command."
      : "Workspace writes: not requested by this command.",
  );
  process.stdout.write(`${lines.join("\n")}\n`);
  return true;
}

async function migrate(args: readonly string[]): Promise<void> {
  const json = args.includes("--json");
  const positionals = args.filter((arg) => arg !== "--json");
  if (positionals.length !== 2 || positionals[0] !== "migrate" || positionals[1] === "--help") {
    throw new Error("Usage: commander migrate <legacy-database-path> [--json]");
  }

  const db = openStore();
  try {
    const activeOwners = db
      .prepare("SELECT owner_pid FROM projects WHERE owner_pid IS NOT NULL")
      .all() as Array<{ owner_pid: unknown }>;
    for (const owner of activeOwners) {
      const pid = Number(owner.owner_pid);
      const presence = inspectProcess(pid);
      if (presence !== "dead") {
        throw new Error(
          "Stop Commander clients with active or unknown project owners before importing.",
        );
      }
    }
    const counts = transaction(db, () => importLegacy(db, positionals[1]!));
    const result = { ok: true, command: "migrate", counts };
    if (json) printResult(result, true);
    else {
      process.stdout.write(
        `Imported ${counts.projects} projects, ${counts.tasks} tasks, ${counts.turns} turns, and ${counts.messages} messages.\n`,
      );
    }
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "migrate") {
    await migrate(args);
    return;
  }

  const controller = new AbortController();
  let interrupted = false;
  const onInterrupt = () => {
    interrupted = true;
    process.exitCode = 130;
    controller.abort(new Error("CLI interrupted."));
    if (!process.stdin.isTTY && !process.stdin.destroyed) process.stdin.destroy();
  };
  process.once("SIGINT", onInterrupt);
  let commander: ReturnType<typeof openCommander> | undefined;
  try {
    const parsed = await parseCliInput(args, readStdin);
    if (controller.signal.aborted) return;
    if (parsed.command.type === "help") {
      const { getCommanderHelp } = await import("./cli.ts");
      const help = getCommanderHelp(parsed.command.topic);
      process.stdout.write(
        `${help.summary}\nUsage: ${help.usage}\n\nCommands:\n${help.commands.map((item) => `  ${item.usage}\n      ${item.summary}`).join("\n")}\n`,
      );
      return;
    }
    commander = openCommander();
    const result = await commander.dispatch(parsed.command, {
      signal: controller.signal,
      onEvent: (event) => printEvent(event, parsed.json),
    });
    if (!result.ok) {
      process.stderr.write(`${result.error.code}: ${result.error.message}\n`);
      process.exitCode = interrupted ? 130 : 1;
      if (parsed.json) printResult(result, true);
      return;
    }
    if (
      parsed.command.type === "turns.start" ||
      parsed.command.type === "turns.resume" ||
      parsed.command.type === "turns.handoff"
    ) {
      const value = result.value as {
        turn?: { id?: string; outcome?: string | null; deliveryState?: string };
      };
      process.stderr.write(
        `Turn ${value.turn?.id ?? ""} ended with ${value.turn?.outcome ?? value.turn?.deliveryState ?? "unknown evidence"}.\n`,
      );
      if (value.turn?.outcome === "failed" || value.turn?.outcome === "uncertain")
        process.exitCode = 1;
    }
    if (
      !parsed.json &&
      result.command === "providers.usage" &&
      "usage" in result.value &&
      typeof result.value.usage === "object"
    )
      printUsage(result.value.usage);
    else if (
      !parsed.json &&
      result.command === "tasks.usage" &&
      "tokenUsage" in result.value &&
      result.value.tokenUsage
    )
      process.stdout.write("Chat usage · " + chatTokenText(result.value.tokenUsage) + "\n");
    else if (!parsed.json && "overview" in result.value) printOverview(result.value.overview);
    else if (!parsed.json && "diff" in result.value) {
      const { patch, truncated } = result.value.diff;
      process.stdout.write(stripVTControlCharacters(patch));
      if (truncated) process.stdout.write("\n[Diff truncated]\n");
    } else if (!parsed.json && parsed.command.type.startsWith("workflows.")) {
      if (!printWorkflowText(result.value, parsed.command.type)) printResult(result, false);
    } else printResult(result, parsed.json);
    if (interrupted) process.exitCode = 130;
  } finally {
    process.removeListener("SIGINT", onInterrupt);
    await commander?.close();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Commander command failed.";
  process.stderr.write(`${message}\n`);
  process.exitCode = process.exitCode ?? 1;
});
