import { resolve } from "node:path";
import {
  CommanderInputError,
  parseCommanderCommand,
  type CommanderCommand,
} from "../../../packages/contracts/src/commander.ts";

export type ParsedCliInput = {
  command: CommanderCommand;
  json: boolean;
};

type Flags = {
  positional: string[];
  values: Map<string, string>;
  booleans: Set<string>;
  json: boolean;
};

const commandHelp = [
  { name: "project list", summary: "List projects.", usage: "commander project list" },
  {
    name: "project create",
    summary: "Add a project root.",
    usage:
      "commander project create <root-path> [--name <name>] [--objective <text>] [--github <owner/repo>]",
  },
  {
    name: "project show",
    summary: "Read a project and its tasks.",
    usage: "commander project show <project-id>",
  },
  {
    name: "project doctor",
    summary: "Run read-only pstack readiness checks on a project.",
    usage: "commander project doctor <project-id> [--json]",
  },
  {
    name: "project update",
    summary: "Update a project name, objective or GitHub repository. Use --github - to unlink.",
    usage:
      "commander project update <project-id> [--name <name>] [--objective <text>] [--github <owner/repo|->]",
  },
  {
    name: "task list",
    summary: "List project tasks.",
    usage: "commander task list <project-id> [--status <status>]",
  },
  {
    name: "task create",
    summary:
      "Create a task with its objective, finish condition, permission profile, kind, and optional pinned mode.",
    usage:
      "commander task create <project-id> <title...> [--objective <text>] [--finish-condition <text>] [--permission-profile <read-only|workspace-write>] [--kind <standard|seat>|--seat] [--pin <instruction>] [--pin-path <abs-path>]",
  },
  {
    name: "task show",
    summary: "Read a task and its turns. Use history get for messages.",
    usage: "commander task show <task-id>",
  },
  {
    name: "task overview",
    summary: "Show workspace changes and recorded subagents. JSON includes their messages.",
    usage: "commander task overview <task-id> [--json]",
  },
  {
    name: "task diff",
    summary: "Preview a tracked file from the task overview.",
    usage: "commander task diff <task-id> <path> [--json]",
  },
  {
    name: "task usage",
    summary: "Show recorded chat tokens across providers and the number of turns with counts.",
    usage: "commander task usage <task-id> [--json]",
  },
  {
    name: "task update",
    summary:
      "Update a task title, objective, finish condition, status, permission profile, or pinned mode.",
    usage:
      "commander task update <task-id> [--title <title>] [--objective <text>] [--finish-condition <text>] [--status <status>] [--permission-profile <read-only|workspace-write>] [--pin <instruction>] [--pin-path <abs-path>|--clear-pin-path]",
  },
  {
    name: "task worktree create",
    summary: "Create or verify an isolated git worktree for a task.",
    usage: "commander task worktree create <task-id> [--base <branch>]",
  },
  {
    name: "task worktree status",
    summary: "Inspect a task's git worktree state.",
    usage: "commander task worktree status <task-id>",
  },
  {
    name: "task worktree remove",
    summary: "Remove a clean task worktree (refuses when dirty).",
    usage: "commander task worktree remove <task-id> [--dry-run]",
  },
  {
    name: "history get",
    summary: "Read exact task messages.",
    usage: "commander history get <task-id> [--after <ordinal>] [--limit <count>]",
  },
  {
    name: "history search",
    summary: "Search exact project history.",
    usage: "commander history search <project-id> <query...>",
  },
  {
    name: "events get",
    summary: "Read committed stream events for reconnect and recovery.",
    usage:
      "commander events get <task-id> [--after <sequence>] [--request-id <id>] [--limit <count>]",
  },
  {
    name: "summary get",
    summary: "Read a project or task summary.",
    usage: "commander summary get <project|task> <id>",
  },
  {
    name: "summary refresh",
    summary: "Refresh a project or task summary.",
    usage: "commander summary refresh <project|task> <id>",
  },
  {
    name: "handoff prepare",
    summary: "Preview and store a bounded handoff packet.",
    usage: "commander handoff prepare <task-id> [request text...]",
  },
  {
    name: "recall",
    summary: "Prepare a bounded, redacted recall packet scoped by task, project, days, and query.",
    usage:
      "commander recall <task-id> [--scope <task|project>] [--days <N>] [--query <text>] [--max-chars <N>]",
  },
  {
    name: "provider list",
    summary: "Show installed CLI providers.",
    usage: "commander provider list",
  },
  {
    name: "provider probe",
    summary: "Probe one provider CLI.",
    usage: "commander provider probe <codex|claude|antigravity>",
  },
  {
    name: "provider configure",
    summary: "Set or clear a provider executable path.",
    usage: "commander provider configure <provider> [--executable <path>|--clear-executable]",
  },
  {
    name: "provider usage",
    summary:
      "Show remaining quota, resets and recorded tokens. Use --refresh to bypass the five-minute cache.",
    usage: "commander provider usage <provider> [--refresh] [--json]",
  },
  {
    name: "chat",
    summary: "Start a fresh provider turn. Prompt text may come from stdin.",
    usage: "commander chat <task-id> <provider> [prompt...] [--model <id>] [--recall <handoff-id>]",
  },
  {
    name: "continue",
    summary: "Start a new user-initiated continue turn that evaluates the task finish condition.",
    usage:
      "commander continue <task-id> <provider> [prompt...] [--model <id>] [--recall <handoff-id>]",
  },
  {
    name: "resume",
    summary: "Resume the latest session for the selected provider.",
    usage: "commander resume <task-id> <source-turn-id> <provider> [prompt...] [--model <id>]",
  },
  {
    name: "handoff send",
    summary: "Prepare bounded context and hand off to another provider.",
    usage:
      "commander handoff send <source-turn-id> <provider> <request text...|stdin> [--model <id>]",
  },
  { name: "stop", summary: "Request stop for one active turn.", usage: "commander stop <turn-id>" },
  {
    name: "reconcile",
    summary: "Resolve uncertain delivery using observed evidence.",
    usage:
      "commander reconcile <turn-id> <not-delivered|delivered|completed|failed|cancelled> <evidence...>",
  },
  {
    name: "panel run",
    summary: "Run a cross-vendor panel across sibling seat tasks and hand off to a judge.",
    usage:
      "commander panel run <project-id> <prompt...> --providers <p1,p2,...> --judge <provider> [--judge-model <id>] [--worktrees] [--base <branch>]",
  },
  {
    name: "panel show",
    summary: "Inspect a completed or running cross-vendor panel.",
    usage: "commander panel show <panel-id>",
  },
  {
    name: "panel list",
    summary: "List panels for a project.",
    usage: "commander panel list <project-id>",
  },
  {
    name: "workflow plan",
    summary: "Create a durable multi-provider feature or bug plan.",
    usage:
      "commander workflow plan <project-id> <title...> --kind <feature|bug> --tier <1|2|3|4> --planners <provider[:model],...> [--objective <text>] [--pstack] [--worktrees] [--pin|--pinned-instruction <text>] [--finish-condition <text>]",
  },
  {
    name: "workflow implement",
    summary: "Implement a selected workflow plan with workspace-write approval.",
    usage:
      "commander workflow implement <task-id> <plan-turn-id> --implementer <provider[:model]> --allow-workspace-write [--fallbacks <provider[:model],...>]",
  },
  {
    name: "workflow verify",
    summary: "Verify the implementation with an explicitly selected provider.",
    usage: "commander workflow verify <task-id> --verifier <provider[:model]>",
  },
  {
    name: "workflow synthesize",
    summary: "Synthesize workflow evidence with an explicitly selected judge.",
    usage: "commander workflow synthesize <task-id> --judge <provider[:model]>",
  },
  {
    name: "artifacts",
    summary:
      "List recorded evidence artifacts (screenshots, videos, traces, PR links, decision logs) for a task.",
    usage: "commander artifacts <task-id> [--turn <turn-id>] [--json]",
  },
  {
    name: "decisions",
    summary: "Read the decision log (decisions.tsv) under a task's execution root.",
    usage: "commander decisions <task-id> [--json]",
  },
  {
    name: "migrate",
    summary: "Import a supported Vibeinator database while Commander is offline.",
    usage: "commander migrate <legacy-database-path>",
  },
] as const;

export function getCommanderHelp(topic?: string): {
  name: "commander";
  usage: string;
  summary: string;
  commands: typeof commandHelp | readonly (typeof commandHelp)[number][];
} {
  const commands = topic
    ? commandHelp.filter((entry) => entry.name === topic || entry.name.startsWith(`${topic} `))
    : commandHelp;
  if (topic && commands.length === 0)
    throw new CommanderInputError(`No help available for ${topic}`);
  return {
    name: "commander",
    usage: "commander <command> [options]",
    summary: "Local CLI for projects, tasks, provider sessions, history, summaries, and handoffs.",
    commands,
  };
}

function parseFlags(
  args: readonly string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[],
): Flags {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  const positional: string[] = [];
  let json = false;
  let positionalOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (positionalOnly) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "--json") {
      if (json) throw new CommanderInputError("--json may be specified once");
      json = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (boolFlags.includes(arg)) {
      if (booleans.has(arg)) throw new CommanderInputError(`${arg} may be specified once`);
      booleans.add(arg);
      continue;
    }
    if (!valueFlags.includes(arg)) throw new CommanderInputError(`Unsupported option ${arg}`);
    if (values.has(arg)) throw new CommanderInputError(`${arg} may be specified once`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new CommanderInputError(`${arg} requires a value`);
    }
    values.set(arg, value);
    index += 1;
  }
  return { positional, values, booleans, json };
}

function requirePositionals(flags: Flags, min: number, max = min): string[] {
  if (flags.positional.length < min || flags.positional.length > max) {
    throw new CommanderInputError(
      `Expected ${min === max ? min : `${min} to ${max}`} positional arguments`,
    );
  }
  return flags.positional;
}

function requiredFlag(flags: Flags, name: string): string {
  const value = flags.values.get(name);
  if (value === undefined) throw new CommanderInputError(`${name} is required`);
  return value;
}

function toCount(value: string, name: string): number {
  if (!/^\d+$/.test(value)) throw new CommanderInputError(`${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed))
    throw new CommanderInputError(`${name} is outside the safe integer range`);
  return parsed;
}

async function promptText(
  positional: readonly string[],
  readStdin: () => Promise<string>,
): Promise<string> {
  if (positional.length > 0) return positional.join(" ");
  const text = await readStdin();
  if (text.length === 0)
    throw new CommanderInputError("Provide prompt text or pipe it through stdin");
  return text;
}

function parseRouteSpec(value: string, name: string): { provider: string; model?: string } {
  const separator = value.indexOf(":");
  if (separator < 0) return { provider: value };
  const provider = value.slice(0, separator);
  const model = value.slice(separator + 1);
  if (provider.length === 0 || model.length === 0) {
    throw new CommanderInputError(`${name} must use provider[:model]`);
  }
  return { provider, model };
}

function parseRouteList(value: string, name: string): Array<{ provider: string; model?: string }> {
  const entries = value.split(",").map((entry) => entry.trim());
  if (entries.length === 0 || entries.some((entry) => entry.length === 0)) {
    throw new CommanderInputError(`${name} must contain one or more provider[:model] routes`);
  }
  return entries.map((entry) => parseRouteSpec(entry, name));
}

function command(
  type: CommanderCommand["type"],
  fields: Record<string, unknown> = {},
): CommanderCommand {
  return parseCommanderCommand({ type, ...fields });
}

/** Parse terminal arguments into the same validated contract used by desktop IPC. */
export async function parseCliInput(
  args: readonly string[],
  readStdin: () => Promise<string>,
): Promise<ParsedCliInput> {
  if (args.length === 0 || args[0] === "help" || args[0] === "--help") {
    const topic = args.slice(1).find((arg) => arg !== "--json");
    return { command: command("help", { topic }), json: args.includes("--json") };
  }

  const [head, subcommand, ...tail] = args;
  if (head === "project" || head === "projects") {
    if (subcommand === "list") {
      const flags = parseFlags(tail, [], []);
      requirePositionals(flags, 0);
      return { command: command("projects.list"), json: flags.json };
    }
    if (subcommand === "create" || subcommand === "add") {
      const flags = parseFlags(tail, ["--name", "--objective", "--github"], []);
      const [rootPath] = requirePositionals(flags, 1);
      return {
        command: command("projects.create", {
          rootPath: resolve(rootPath),
          githubRepo: flags.values.get("--github"),
          name: flags.values.get("--name"),
          objective: flags.values.get("--objective"),
        }),
        json: flags.json,
      };
    }
    if (subcommand === "show" || subcommand === "get") {
      const flags = parseFlags(tail, [], []);
      const [projectId] = requirePositionals(flags, 1);
      return { command: command("projects.get", { projectId }), json: flags.json };
    }
    if (subcommand === "doctor") {
      const flags = parseFlags(tail, [], []);
      const [projectId] = requirePositionals(flags, 1);
      return { command: command("projects.doctor", { projectId }), json: flags.json };
    }
    if (subcommand === "update") {
      const flags = parseFlags(tail, ["--name", "--objective", "--github"], []);
      const [projectId] = requirePositionals(flags, 1);
      const fields: Record<string, unknown> = { projectId };
      if (flags.values.has("--name")) fields.name = requiredFlag(flags, "--name");
      if (flags.values.has("--objective")) fields.objective = requiredFlag(flags, "--objective");
      if (flags.values.has("--github")) {
        const repo = requiredFlag(flags, "--github");
        fields.githubRepo = repo === "-" ? "" : repo;
      }
      return { command: command("projects.update", fields), json: flags.json };
    }
  }

  if (head === "task" || head === "tasks") {
    if (subcommand === "list") {
      const flags = parseFlags(tail, ["--status"], []);
      const [projectId] = requirePositionals(flags, 1);
      return {
        command: command("tasks.list", { projectId, status: flags.values.get("--status") }),
        json: flags.json,
      };
    }
    if (subcommand === "create" || subcommand === "add") {
      const flags = parseFlags(
        tail,
        [
          "--objective",
          "--finish-condition",
          "--permission-profile",
          "--pin",
          "--pin-path",
          "--kind",
        ],
        ["--seat"],
      );
      const [projectId, ...titleParts] = requirePositionals(flags, 2, Number.MAX_SAFE_INTEGER);
      const kind = flags.booleans.has("--seat") ? "seat" : flags.values.get("--kind");
      return {
        command: command("tasks.create", {
          projectId,
          title: titleParts.join(" "),
          objective: flags.values.get("--objective"),
          finishCondition: flags.values.get("--finish-condition"),
          permissionProfile: flags.values.get("--permission-profile"),
          pinnedInstruction: flags.values.get("--pin"),
          pinnedPath: flags.values.get("--pin-path"),
          kind,
        }),
        json: flags.json,
      };
    }
    if (subcommand === "overview" || subcommand === "diff") {
      const flags = parseFlags(tail, [], []);
      const [taskId, path] = requirePositionals(flags, subcommand === "diff" ? 2 : 1);
      return {
        command:
          subcommand === "diff"
            ? command("tasks.diff", { taskId, path })
            : command("tasks.overview", { taskId }),
        json: flags.json,
      };
    }
    if (subcommand === "show" || subcommand === "get" || subcommand === "usage") {
      const flags = parseFlags(tail, [], []);
      const [taskId] = requirePositionals(flags, 1);
      return {
        command: command(subcommand === "usage" ? "tasks.usage" : "tasks.get", { taskId }),
        json: flags.json,
      };
    }
    if (subcommand === "update") {
      const flags = parseFlags(
        tail,
        [
          "--title",
          "--objective",
          "--finish-condition",
          "--status",
          "--permission-profile",
          "--pin",
          "--pin-path",
        ],
        ["--clear-pin-path"],
      );
      const [taskId] = requirePositionals(flags, 1);
      const fields: Record<string, unknown> = { taskId };
      if (flags.values.has("--title")) fields.title = requiredFlag(flags, "--title");
      if (flags.values.has("--objective")) fields.objective = requiredFlag(flags, "--objective");
      if (flags.values.has("--finish-condition")) {
        fields.finishCondition = requiredFlag(flags, "--finish-condition");
      }
      if (flags.values.has("--status")) fields.status = requiredFlag(flags, "--status");
      if (flags.values.has("--permission-profile")) {
        fields.permissionProfile = requiredFlag(flags, "--permission-profile");
      }
      if (flags.values.has("--pin")) fields.pinnedInstruction = requiredFlag(flags, "--pin");
      if (flags.values.has("--pin-path") && flags.booleans.has("--clear-pin-path")) {
        throw new CommanderInputError("Choose either --pin-path or --clear-pin-path");
      }
      if (flags.values.has("--pin-path")) fields.pinnedPath = requiredFlag(flags, "--pin-path");
      if (flags.booleans.has("--clear-pin-path")) fields.pinnedPath = null;
      return { command: command("tasks.update", fields), json: flags.json };
    }
    if (subcommand === "worktree") {
      const [action, ...rest] = tail;
      if (action === "create") {
        const flags = parseFlags(rest, ["--base"], []);
        const [taskId] = requirePositionals(flags, 1);
        return {
          command: command("tasks.worktree.create", {
            taskId,
            baseBranch: flags.values.get("--base"),
          }),
          json: flags.json,
        };
      }
      if (action === "status") {
        const flags = parseFlags(rest, [], []);
        const [taskId] = requirePositionals(flags, 1);
        return { command: command("tasks.worktree.status", { taskId }), json: flags.json };
      }
      if (action === "remove") {
        const flags = parseFlags(rest, [], ["--dry-run"]);
        const [taskId] = requirePositionals(flags, 1);
        return {
          command: command("tasks.worktree.remove", {
            taskId,
            ...(flags.booleans.has("--dry-run") ? { dryRun: true } : {}),
          }),
          json: flags.json,
        };
      }
    }
  }

  if (head === "history") {
    if (subcommand === "get" || subcommand === "show") {
      const flags = parseFlags(tail, ["--after", "--limit"], []);
      const [taskId] = requirePositionals(flags, 1);
      return {
        command: command("history.get", {
          taskId,
          afterOrdinal: flags.values.has("--after")
            ? toCount(requiredFlag(flags, "--after"), "--after")
            : undefined,
          limit: flags.values.has("--limit")
            ? toCount(requiredFlag(flags, "--limit"), "--limit")
            : undefined,
        }),
        json: flags.json,
      };
    }
    if (subcommand === "search") {
      const flags = parseFlags(tail, ["--limit"], []);
      const [projectId, ...queryParts] = requirePositionals(flags, 2, Number.MAX_SAFE_INTEGER);
      return {
        command: command("history.search", {
          projectId,
          query: queryParts.join(" "),
          limit: flags.values.has("--limit")
            ? toCount(requiredFlag(flags, "--limit"), "--limit")
            : undefined,
        }),
        json: flags.json,
      };
    }
  }

  if (head === "events" && subcommand === "get") {
    const flags = parseFlags(tail, ["--after", "--request-id", "--limit"], []);
    const [taskId] = requirePositionals(flags, 1);
    return {
      command: command("events.get", {
        taskId,
        afterSequence: flags.values.has("--after")
          ? toCount(requiredFlag(flags, "--after"), "--after")
          : undefined,
        requestId: flags.values.get("--request-id"),
        limit: flags.values.has("--limit")
          ? toCount(requiredFlag(flags, "--limit"), "--limit")
          : undefined,
      }),
      json: flags.json,
    };
  }

  if (head === "summary" || head === "summaries") {
    if (subcommand === "get" || subcommand === "refresh") {
      const flags = parseFlags(tail, [], []);
      const [kind, id] = requirePositionals(flags, 2);
      if (kind !== "project" && kind !== "task")
        throw new CommanderInputError("Summary scope must be project or task");
      return {
        command: command(subcommand === "get" ? "summaries.get" : "summaries.refresh", {
          scope: { kind, id },
        }),
        json: flags.json,
      };
    }
  }

  if (head === "handoff" && subcommand === "prepare") {
    const flags = parseFlags(tail, ["--max-chars"], []);
    const [taskId, ...requestParts] = requirePositionals(flags, 1, Number.MAX_SAFE_INTEGER);
    const currentRequest = await promptText(requestParts, readStdin);
    return {
      command: command("handoffs.prepare", {
        taskId,
        currentRequest,
        maxChars: flags.values.has("--max-chars")
          ? toCount(requiredFlag(flags, "--max-chars"), "--max-chars")
          : undefined,
      }),
      json: flags.json,
    };
  }

  if (head === "provider" || head === "providers") {
    if (subcommand === "list") {
      const flags = parseFlags(tail, [], []);
      requirePositionals(flags, 0);
      return { command: command("providers.list"), json: flags.json };
    }
    if (subcommand === "probe" || subcommand === "usage") {
      const flags = parseFlags(tail, [], subcommand === "usage" ? ["--refresh"] : []);
      const [provider] = requirePositionals(flags, 1);
      return {
        command: command(subcommand === "probe" ? "providers.probe" : "providers.usage", {
          provider,
          ...(flags.booleans.has("--refresh") ? { refresh: true } : {}),
        }),
        json: flags.json,
      };
    }
    if (subcommand === "configure") {
      const flags = parseFlags(tail, ["--executable"], ["--clear-executable"]);
      const [provider] = requirePositionals(flags, 1);
      if (flags.booleans.has("--clear-executable") && flags.values.has("--executable")) {
        throw new CommanderInputError("Choose --executable or --clear-executable");
      }
      const executable = flags.booleans.has("--clear-executable")
        ? null
        : flags.values.get("--executable");
      return {
        command: command("providers.configure", { provider, executable }),
        json: flags.json,
      };
    }
  }

  if (head === "recall") {
    const flags = parseFlags(args.slice(1), ["--scope", "--days", "--query", "--max-chars"], []);
    const [taskId] = requirePositionals(flags, 1);
    return {
      command: command("recall.prepare", {
        taskId,
        scope: flags.values.get("--scope"),
        days: flags.values.has("--days")
          ? toCount(requiredFlag(flags, "--days"), "--days")
          : undefined,
        query: flags.values.get("--query"),
        maxChars: flags.values.has("--max-chars")
          ? toCount(requiredFlag(flags, "--max-chars"), "--max-chars")
          : undefined,
      }),
      json: flags.json,
    };
  }

  if (head === "chat") {
    const flags = parseFlags([subcommand, ...tail], ["--model", "--recall"], []);
    const [taskId, provider, ...promptParts] = requirePositionals(
      flags,
      2,
      Number.MAX_SAFE_INTEGER,
    );
    const prompt = await promptText(promptParts, readStdin);
    return {
      command: command("turns.start", {
        taskId,
        provider,
        model: flags.values.get("--model"),
        prompt,
        recallHandoffId: flags.values.get("--recall"),
      }),
      json: flags.json,
    };
  }

  if (head === "continue") {
    const flags = parseFlags([subcommand, ...tail], ["--model", "--recall"], []);
    const [taskId, provider, ...promptParts] = requirePositionals(
      flags,
      2,
      Number.MAX_SAFE_INTEGER,
    );
    return {
      command: command("turns.continue", {
        taskId,
        provider,
        model: flags.values.get("--model"),
        prompt: promptParts.length > 0 ? promptParts.join(" ") : undefined,
        recallHandoffId: flags.values.get("--recall"),
      }),
      json: flags.json,
    };
  }

  if (head === "resume") {
    const flags = parseFlags([subcommand, ...tail], ["--model"], []);
    const [taskId, sourceTurnId, provider, ...promptParts] = requirePositionals(
      flags,
      3,
      Number.MAX_SAFE_INTEGER,
    );
    const prompt = await promptText(promptParts, readStdin);
    return {
      command: command("turns.resume", {
        taskId,
        sourceTurnId,
        provider,
        model: flags.values.get("--model"),
        prompt,
      }),
      json: flags.json,
    };
  }

  if (head === "handoff" && subcommand === "send") {
    const flags = parseFlags(tail, ["--model"], []);
    const [sourceTurnId, provider, ...promptParts] = requirePositionals(
      flags,
      2,
      Number.MAX_SAFE_INTEGER,
    );
    const prompt = await promptText(promptParts, readStdin);
    return {
      command: command("turns.handoff", {
        sourceTurnId,
        provider,
        model: flags.values.get("--model"),
        prompt,
      }),
      json: flags.json,
    };
  }

  if (head === "stop") {
    const flags = parseFlags(args.slice(1), [], []);
    const [turnId] = requirePositionals(flags, 1);
    return { command: command("turns.stop", { turnId }), json: flags.json };
  }

  if (head === "reconcile") {
    const flags = parseFlags(args.slice(1), [], []);
    const [turnId, resolution, ...evidenceParts] = requirePositionals(
      flags,
      3,
      Number.MAX_SAFE_INTEGER,
    );
    return {
      command: command("turns.reconcile", {
        turnId,
        resolution,
        evidence: evidenceParts.join(" "),
      }),
      json: flags.json,
    };
  }

  if (head === "panel" || head === "panels") {
    if (subcommand === "run") {
      const flags = parseFlags(
        tail,
        ["--providers", "--judge", "--judge-model", "--base"],
        ["--worktrees"],
      );
      const [projectId, ...promptParts] = requirePositionals(flags, 1, Number.MAX_SAFE_INTEGER);
      const providersRaw = requiredFlag(flags, "--providers")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
      const judgeProvider = requiredFlag(flags, "--judge");
      return {
        command: command("panels.run", {
          projectId,
          prompt: await promptText(promptParts, readStdin),
          providers: providersRaw,
          judgeProvider,
          judgeModel: flags.values.get("--judge-model"),
          ...(flags.booleans.has("--worktrees") ? { useWorktrees: true } : {}),
          baseBranch: flags.values.get("--base"),
        }),
        json: flags.json,
      };
    }
    if (subcommand === "show" || subcommand === "get") {
      const flags = parseFlags(tail, [], []);
      const [panelId] = requirePositionals(flags, 1);
      return { command: command("panels.get", { panelId }), json: flags.json };
    }
    if (subcommand === "list") {
      const flags = parseFlags(tail, [], []);
      const [projectId] = requirePositionals(flags, 1);
      return { command: command("panels.list", { projectId }), json: flags.json };
    }
  }

  if (head === "workflow" || head === "workflows") {
    if (subcommand === "plan") {
      const flags = parseFlags(
        tail,
        [
          "--objective",
          "--kind",
          "--tier",
          "--planners",
          "--pin",
          "--pinned-instruction",
          "--finish-condition",
        ],
        ["--pstack", "--worktrees", "--use-worktrees"],
      );
      const [projectId, ...titleParts] = requirePositionals(flags, 2, Number.MAX_SAFE_INTEGER);
      if (flags.booleans.has("--worktrees") && flags.booleans.has("--use-worktrees")) {
        throw new CommanderInputError("Choose either --worktrees or --use-worktrees");
      }
      if (flags.values.has("--pin") && flags.values.has("--pinned-instruction")) {
        throw new CommanderInputError("Choose either --pin or --pinned-instruction");
      }
      return {
        command: command("workflows.plan", {
          projectId,
          title: titleParts.join(" "),
          objective: flags.values.get("--objective") ?? "",
          kind: requiredFlag(flags, "--kind"),
          tier: toCount(requiredFlag(flags, "--tier"), "--tier"),
          planners: parseRouteList(requiredFlag(flags, "--planners"), "--planners"),
          pstack: flags.booleans.has("--pstack"),
          useWorktrees: flags.booleans.has("--worktrees") || flags.booleans.has("--use-worktrees"),
          pinnedInstruction: flags.values.get("--pin") ?? flags.values.get("--pinned-instruction"),
          finishCondition: flags.values.get("--finish-condition"),
        }),
        json: flags.json,
      };
    }
    if (subcommand === "implement") {
      const flags = parseFlags(
        tail,
        ["--implementer", "--fallbacks"],
        ["--allow-workspace-write", "--workspace-write"],
      );
      const [taskId, planTurnId] = requirePositionals(flags, 2);
      if (
        !flags.booleans.has("--allow-workspace-write") &&
        !flags.booleans.has("--workspace-write")
      ) {
        throw new CommanderInputError(
          "--allow-workspace-write is required before workflow implementation",
        );
      }
      if (
        flags.booleans.has("--allow-workspace-write") &&
        flags.booleans.has("--workspace-write")
      ) {
        throw new CommanderInputError("Choose either --allow-workspace-write or --workspace-write");
      }
      const fallbackValue = flags.values.get("--fallbacks");
      return {
        command: command("workflows.implement", {
          taskId,
          planTurnId,
          implementer: parseRouteSpec(requiredFlag(flags, "--implementer"), "--implementer"),
          allowWorkspaceWrite: true,
          fallbacks:
            fallbackValue === undefined ? [] : parseRouteList(fallbackValue, "--fallbacks"),
        }),
        json: flags.json,
      };
    }
    if (subcommand === "verify") {
      const flags = parseFlags(tail, ["--verifier"], []);
      const [taskId] = requirePositionals(flags, 1);
      return {
        command: command("workflows.verify", {
          taskId,
          verifier: parseRouteSpec(requiredFlag(flags, "--verifier"), "--verifier"),
        }),
        json: flags.json,
      };
    }
    if (subcommand === "synthesize") {
      const flags = parseFlags(tail, ["--judge"], []);
      const [taskId] = requirePositionals(flags, 1);
      return {
        command: command("workflows.synthesize", {
          taskId,
          judge: parseRouteSpec(requiredFlag(flags, "--judge"), "--judge"),
        }),
        json: flags.json,
      };
    }
  }

  if (head === "artifacts") {
    const flags = parseFlags(args.slice(1), ["--turn"], []);
    const [taskId] = requirePositionals(flags, 1);
    return {
      command: command("artifacts.list", {
        taskId,
        turnId: flags.values.get("--turn"),
      }),
      json: flags.json,
    };
  }

  if (head === "decisions") {
    const flags = parseFlags(args.slice(1), [], []);
    const [taskId] = requirePositionals(flags, 1);
    return { command: command("decisions.get", { taskId }), json: flags.json };
  }

  throw new CommanderInputError("Unknown command. Run commander help for supported commands.");
}
