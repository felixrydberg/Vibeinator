# Commander

Commander is a local-first coding-agent workspace with a CLI and one Electron desktop app. The Vibeinator repository stores project and task history in SQLite and supports Codex, Claude Code, and Antigravity provider CLIs.

Try the standalone CLI with a Rust toolchain:

    cargo run -p commander-cli -- --help

The replacement and recovery rationale is recorded in [docs/COMMANDER.md](docs/COMMANDER.md), with implementation decisions in [docs/decisions.tsv](docs/decisions.tsv). [UPSTREAM.md](UPSTREAM.md) records source provenance and license notices.

## Requirements and desktop setup

- Node.js 24.13.1 or later in the Node 24 series (the package engine is below 25).
- Bun 1.4.4.
- Rust stable 1.92 or later. On Windows, the MSVC toolchain.
- Install and authenticate any provider CLI you plan to use. Commander uses the installed provider's own login and permission behavior.

From the repository root:

    bun install --frozen-lockfile
    bun run typecheck
    bun run dev

The development command builds and starts the desktop app. Use `bun run build` to build it, then `bun run start` to open the existing build. The `commander` script runs the local CLI:

    bun run commander help
    bun run commander project list

## Local data

Commander stores its database at `VIBEINATOR_HOME/userdata/commander.sqlite`. VIBEINATOR_HOME defaults to `~/.vibeinator`. Keep this directory outside any working project so provider tools cannot read Commander history through the project root. Set VIBEINATOR_HOME to a separate directory for an isolated project, migration, or verification run. The database uses SQLite WAL mode with full synchronous commits. Close Commander before copying its home so the database and sidecars form a consistent backup.

For example, set a private workspace home outside the repository before adding a project.

PowerShell:

    $env:VIBEINATOR_HOME = "$env:LOCALAPPDATA\Commander-dev"
    bun run commander project create . --name "Vibeinator" --objective "Improve the Commander workspace"

POSIX shell:

    export VIBEINATOR_HOME="$HOME/.vibeinator-commander-dev"
    bun run commander project create . --name "Vibeinator" --objective "Improve the Commander workspace"

The CLI resolves a local project path such as `.` to an absolute path. Stored and imported project roots must already be absolute.

## CLI

Create a task from the project ID returned by project creation, then start a provider turn:

    bun run commander task create <project-id> "Review storage recovery" --objective "Find and fix recovery defects"
    bun run commander provider list
    bun run commander provider probe codex
    bun run commander chat <task-id> codex "Inspect the recovery path and report findings"

Prompt text can be passed as arguments or read from standard input. When a prompt is omitted, the CLI reads the full non-interactive stdin stream:

    Get-Content .\prompt.txt -Raw | bun run commander chat <task-id> codex

The same input rule applies to resume and handoff send:

    bun run commander resume <task-id> <latest-turn-id> codex "Continue with this new request"
    bun run commander handoff send <latest-turn-id> claude "Continue the task with this request"

Use `bun run commander help <topic>` for command-specific syntax. The command groups are:

| Group               | Commands                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Projects and tasks  | `project list/create/show/update/doctor`, `task list/create/show/update/usage/overview/diff`, `task worktree create/status/remove` |
| Local sandboxes     | `task sandbox create/status/exec/stop/restart/rebuild/remove`                                                                      |
| Provider turns      | `chat`, `continue`, `resume`, `handoff send`, `stop`, `reconcile`, `panel run/show/list`                                           |
| History and context | `history get/search`, `events get`, `summary get/refresh`, `handoff prepare`, `recall`, `artifacts`, `decisions`                   |
| Providers           | `provider list/probe/configure/usage`                                                                                              |
| Import              | `migrate`                                                                                                                          |

Add `--json` to emit committed stream events as JSON lines and the final command result as JSON. In normal mode, streamed assistant text goes to stdout and status messages go to stderr. A failed or uncertain provider turn exits nonzero. Ctrl+C exits with status 130.

## Run a thread in a local Docker Sandbox

Install the [standalone Docker Sandboxes CLI](https://docs.docker.com/get-docker/sandboxes/), run `sbx login`, and check `sbx diagnose`. If the global network policy is uninitialized, use `sbx policy init --help` to choose a policy for all local sandboxes. Local sandboxes require hardware virtualization. Docker Desktop and Docker Engine are optional. Ordinary tasks need none of these.

Use a local Git project with a commit. Commander creates a worktree and starts a detached sandbox with that worktree as its working directory. To use an existing task, run `bun run commander task sandbox create <task-id>`. If setup fails, retry with the task ID in the error.

    bun run commander task create <project-id> "Test the API" --sandbox --port 8080
    bun run commander task sandbox exec <task-id> -- python3 -m unittest
    bun run commander task sandbox exec <task-id> --detach -- python3 -m http.server 8080
    bun run commander task sandbox status <task-id> --json

Use a template with the tools your project needs. For shared defaults, commit a `.commander-sandbox.json` file at the repository root. Both fields are optional.

```json
{ "template": "my-org/dev-shell:v1", "ports": [8080, 5432] }
```

Review the template before you create the sandbox. It can write to the worktree. Supplying `--agent`, `--template` or `--port 8080,5432` replaces the file's defaults for that sandbox. The default is the built-in shell template with no published ports. Each published TCP port gets an available loopback port. Check `status` after each restart.

- Only the worktree is mounted. Its `.git` file points to the project's repository outside the sandbox, so expect Git commands inside it to fail. Commit from your machine.
- Pressing Ctrl+C during `create`, `restart` or `rebuild` waits for `sbx` to finish, so the sandbox is not left half made.
- `task sandbox stop <task-id>` stops processes. `restart` retains the filesystem. Start services again after a restart.
- `task sandbox rebuild <task-id>` replaces the sandbox using the saved settings. `remove` deletes it. Both discard VM-only data and preserve the worktree, including uncommitted changes. Remove and create again to change settings.
- Remove the sandbox before archiving the thread or removing its worktree. Stopping a turn or closing Commander leaves the sandbox in place.

### Run the provider and smoke tests in the VM

Choose a Docker kit explicitly when creating the sandbox. Configure a service secret with Docker using the sandbox name from the creation report. Keep credentials out of the project, chat and command arguments.

    bun run commander task create <project-id> "Test the API" --sandbox --agent codex --permission-profile workspace-write
    sbx secret set --sandbox <sandbox-name> openai
    bun run commander chat <task-id> codex "Run the project's smoke tests"
    bun run commander task sandbox exec <task-id> -- python3 -m unittest

For Claude use `--agent claude` and the `anthropic` service. Existing global service secrets also apply. Commander checks secret availability by name. Docker handles credentials through its host proxy. A configured secret can still expire or lack permission.

The default shell VM needs a preinstalled guest CLI and a working guest authentication check before chat. Use a trusted template with the required tools and proxy support. Never mount host login stores or bake keys into images. To switch kits, remove and recreate the sandbox. Only the worktree survives removal.

Provider probes, sessions, tools and smoke tests run in the VM. Host executable overrides do not apply. If the VM, CLI or authentication is unavailable, the turn is blocked. Use Linux-compatible tests and install their dependencies inside the VM. A Windows desktop check requires a separate Windows environment.

Stop shuts down the entire task VM, including services. Use `task sandbox restart` before continuing. Restart preserves native sessions. After rebuild, removal or a move between host and VM, use a fresh handoff. Interrupting a standalone `exec` may leave its process running. Use `task sandbox stop` to stop it.

## Thread summary

Use **Toggle summary** in the thread header to show or hide the right sidebar. Select a tracked file to preview its diff. **Refresh summary** picks up edits made outside Commander. The CLI uses the same commands as the desktop.

Select a Codex or Claude subagent to read the main agent's requests and the subagent's replies alongside the main conversation. You can keep chatting in the main thread, switch subagents in the list or select **Back to summary** to see Git changes again.

    bun run commander task overview <task-id>
    bun run commander task overview <task-id> --json
    bun run commander task diff <task-id> "src/example.ts" --json

Git shows staged and unstaged changes together against HEAD in the task worktree or project folder. Other tasks can edit the same folder. The list includes untracked filenames and excludes submodules. Renames appear as a deletion and an addition. A new repository uses an empty tree as its base. Commander skips Git for imported projects. File lists stop at 200 entries and diff previews at 65,536 characters. Check the truncation flags in the JSON before treating a result as complete.

The count covers distinct subagents reported in the task's latest 256 subagent events. Older turns without these events have no subagent history. The JSON field `value.overview.subagents` includes the read-only messages, each limited to 4,096 characters. A subagent with no reported final state shows as unknown after its parent turn ends.

- [Codex](https://learn.chatgpt.com/docs/app-server) can report child thread IDs, requests and final replies.
- [Claude Code](https://code.claude.com/docs/en/headless#follow-subagent-messages) can forward child messages. Commander sets `CLAUDE_CODE_FORWARD_SUBAGENT_TEXT=1` for Claude turns unless you already set it. Commander ignores thinking blocks.

## Providers, models, and usage

Provider probes report installation, version, authentication state, supported session and usage capabilities, and any model information the provider exposes. Codex's visible model list comes from its `debug models --bundled` probe. Treat those entries as suggestions. Commander also accepts a custom safe Codex model ID. Claude accepts a supplied model ID or alias and lets Claude validate it. When Antigravity reports a model catalog, Commander checks supplied IDs against that catalog.

Each thread keeps its own provider, model and effort: what you picked and have not sent, else its latest turn. New threads start from your last pick. **Auto** leaves the model or effort to the provider CLI. The reply and the composer then say what the CLI reported using, such as **Auto (Opus 5.5)**, and the next turn is still sent without one. A CLI that reports nothing shows only **Auto**. Turns store what was asked for (`model`, `reasoningEffort`) and what was used (`used`) separately, and `turn.route` events report the latter.

Configure a provider executable with `provider configure <provider> --executable <path>`. Use a bare command name resolved through PATH, such as `codex`, or an absolute executable path. Absolute paths can contain spaces. Do not append shell arguments. Use `--clear-executable` to restore the provider default.

New tasks default to the `read-only` permission profile (Codex sandbox `read-only`, Claude `--permission-mode plan`, Antigravity [`plan` mode](https://antigravity.google/docs/cli/modes/)). Tasks can opt into two profiles that can edit files:

- `auto` is the default for **Build** in the desktop app, including the implementation turn of a planned build. The provider reviews its own actions (Codex sandbox `workspace-write` with its `auto_review` reviewer, Claude `--permission-mode auto`, Antigravity `auto` mode). Claude and Antigravity can still pass a request on to you. Codex's reviewer decides by itself.
- `workspace-write` allows file edits and asks you about other actions (Codex sandbox `workspace-write`, Claude `--permission-mode acceptEdits`, Antigravity `accept-edits` mode).

You can change a thread's profile between messages. The next message uses it, also when it resumes the provider's session. It cannot change while a reply is running. The provider CLI enforces its own mode and decides when to ask.

### Answer permission requests

When a provider asks for permission, the turn waits. The desktop thread shows the exact command or path with **Allow once**, **Allow for this thread** and **Decline**, and the sidebar shows "Needs approval". From the CLI:

    bun run commander approvals list [task-id] --json
    bun run commander approvals allow <approval-id> [--thread]
    bun run commander approvals decline <approval-id>

- **Allow for this thread** covers only the same provider, action kind and exact command or path, and never extends to running outside the sandbox if the first request did not. A rule given in a task's Docker Sandbox applies only in that sandbox, and a rebuilt sandbox asks again. Rules given on your machine do not apply inside one. It is unavailable when Commander removed a credential from the request, or when the request is not a plain command or path.
- The first answer counts. A request never times out, and a waiting turn keeps its folder's writer slot. Stop declines the request and ends the turn. After a crash or restart the request expires and the turn needs review.
- A `read-only` task stays read-only. Commander declines writes and commands without asking. Reads inside installed skill folders are allowed without asking. Hidden planners and panel seats never ask. They may also read their project and `~/.agents/pstack-models.md`. A plan with no reply is marked failed.
- An approved Codex action may run outside its sandbox. The card says so.
- The thread lists every action that was refused. A turn that was refused an action, changed nothing and sent no reply counts as failed.

## Start a thread

**New thread** (Ctrl+N) opens the new chat screen. Type a message and press Enter. Commander creates the thread, names it from the first line and sends the text as its first message. **Chat** is read-only. **Build** gives the thread `auto` permissions and starts without a plan. The project, provider, model and effort are shown under the message box. **Thread settings** holds the name, pinned instruction, finish condition, isolated worktree and planning options.

If the first message cannot be sent, the text stays in the new thread's message box. Unsent text on the new chat screen stays in memory for each project while the app is open.

## Compare plans and implement a feature or bug fix

To start from a GitHub issue, sign in with `gh auth login` and enter `owner/repository` or a GitHub.com repository URL when creating the project. For an existing project, right-click it in the sidebar, choose **Configure project** and edit or clear the GitHub repository. The CLI accepts `--github owner/repository` on `project create` and `project update`, and `--github -` on `project update` to unlink.

Commander loads up to 200 recent open issues through the GitHub CLI. On the new chat screen, type `#` and part of a number, title or description to pick one. Picking an issue switches to **Build** and links it. Your own text is added to the issue as a note. Long issues are shortened to fit, and the linked issue says so. Commander saves the original repository and issue number with the workflow. Each planner, including the one combining proposals, receives the issue URL, the issue text and your note. With pstack enabled, the same prompt requests the appropriate pstack playbook. Comments and labels are not fetched automatically. You can always describe the work yourself, also offline.

To plan first, choose **Build**, open **Thread settings** and set **Planning** to T1 through T4. Commander offers a tier when the text looks risky or large. The check runs locally on keywords and length. Commander also words the request as a feature or a bug fix, going by the issue title or your text. T4 requires manual handoffs. Select one or more planners, optional model IDs, pstack guidance, and whether to isolate each proposal in its own Git worktree. Planning is read-only. Worktrees run in parallel from the Git base and exclude uncommitted changes from the original directory. Shared-root plans run in sequence.

Use **Full comparison** for a larger reader. Topic filters show matching passages from each proposal. You can ask a judge for a combined proposal. Selecting a plan sets the implementer to its author. Change the provider or model independently, then authorize workspace writes. This grants write access for that implementation and its selected fallback turns only. Verify separately to get a read-only review. Open **Review & verify** to inspect the result, request revisions or explicitly mark the thread complete. **Details** holds permissions, instructions, worktrees, summaries, evidence and decisions. Ctrl+B toggles the sidebar.

Commander resumes the selected planner's latest session when the task, provider, requested model, worktree and session support match. A blank model means the provider default. Pin a model for a reproducible selection. Resume sends a short instruction and retains the session's context. Cache hits depend on the provider. Cards and checkpoints show cached input when reported. Changing models or providers uses a fresh handoff with the selected plan. Stale source turns or changed working directories require review.

Fallbacks are opt-in per implementation and tried in your selected order. A confirmed terminal quota failure can trigger a fresh handoff to an authorized provider with a live quota reading. Missing, stale, expired or exhausted quota readings cannot authorize automatic dispatch. Stop, generic rate limits, ambiguous delivery, approval failures and restart never trigger automatic retries. A paused task remains available for manual recovery.

CLI examples use explicit routes. Substitute the current task ID returned by each command, since implementing another planner's proposal activates its task. Use `--json` to see full proposals or `task show <task-id> --json` to reopen a comparison.

    bun run commander workflow plan <project-id> "Add audit events" --kind feature --tier 3 --planners codex,claude --pstack --worktrees --json
    bun run commander workflow synthesize <task-id> --judge codex --json
    bun run commander workflow implement <task-id> <plan-turn-id> --implementer claude --allow-workspace-write --fallbacks antigravity:<model-id>
    bun run commander workflow verify <active-task-id> --verifier codex --json

## pstack harness workflows

Commander supports developing external repositories with pstack skills across Codex, Claude, and Antigravity:

- **Permission profiles & pinned mode:** Pass `--permission-profile <read-only|auto|workspace-write>`, `--pin "<instruction>"`, `--pin-path <abs-path>`, and `--finish-condition "<text>"` on `task create` or `task update`. Every turn records its profile, exact pinned preamble, and resolved path. `provider probe` reports pstack installation per provider.
- **Parallel chats**. In the desktop app, open or create another chat and send a message while the first chat runs. Stop affects only the selected chat. Unsent drafts stay in memory while you switch chats. In one folder, separate chats can run together with at most one that can edit files.
- **Parallel writers**. Give each writer a separate worktree. Use `task worktree create <task-id> [--base <branch>]`, `task worktree status <task-id>`, and `task worktree remove <task-id> [--dry-run]`. Worktrees live under `VIBEINATOR_HOME/worktrees/<project-id>/<task-id>` outside every project root. Removal refuses when the worktree is dirty.
- **Cross-vendor panels & seat tasks:** Run `panel run <project-id> <prompt...> --providers codex,claude,antigravity --judge claude [--worktrees] [--base <branch>]` to fan out across sibling read-only `seat` tasks and hand results to a judge on another vendor. Create standalone seats with `task create <project-id> "<title>" --seat` and consume `chat ... --json` (which includes `assistantText`, `turn`, and `task`).
- **Bounded recall:** Prepare a redacted, bounded recall packet with `recall <task-id> [--scope task|project] [--days <N>] [--query <text>]` and attach it to the next turn with `chat ... --recall <handoff-id>` or `continue ... --recall <handoff-id>`. Providers never read SQLite directly.
- **Continue turns & finish conditions:** Start a user-initiated continue turn with `continue <task-id> <provider> [prompt...]`. Each continue turn records a new request before dispatch and stores `finishVerdict` (`met`, `not-met`, or `inconclusive`) plus `finishEvidence` without auto-completing the task.
- **Evidence & project doctor:** Inspect recorded artifacts (screenshots, videos, traces, `decisions.tsv`, PR links) with `artifacts <task-id>` and `decisions <task-id>`. Run `project doctor <project-id> --json` for a read-only readiness check (pstack per provider, `AGENTS.md`, `verify-<app>` skill, git/worktree state, permission profile, `~/.agents/pstack-models.md`) with fix suggestions.

### Account quota

The desktop displays saved quota at startup while checking for updates. It checks the shared cache every minute, when a quota resets, when the window regains focus and after a turn finishes. Hover over a provider for reset times and the last update. The sidebar prioritizes session or five-hour limits and uses the selected Antigravity model group when known. Rings turn amber below 25% and red below 10%. Click a provider row for details, or open **Settings** and select **Providers** to change the active provider and view **Usage**. Each available limit shows the remaining percentage or count and a countdown when the provider supplies a reset time. **Refresh** requests a new reading. The same operations work from the CLI.

    bun run commander provider usage codex
    bun run commander provider usage claude --refresh
    bun run commander provider usage antigravity --json

| Provider    | Source                                                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex       | The local [app-server](https://learn.chatgpt.com/docs/app-server) supplies ChatGPT quota windows through `account/rateLimits/read` and a credit balance when available.                                                                          |
| Claude      | Commander requests the built-in `/usage` report with tools and session persistence disabled. [Structured limits](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport) depend on the CLI version, account plan and authorization. |
| Antigravity | [`agy usage --json`](https://antigravity.google/docs/cli/commands/usage/) requires version 1.5.22 or later and a supported sign-in.                                                                                                              |

The CLI and desktop share a five-minute SQLite cache. A passed reset time triggers a new read on the next request. If refresh fails, the last successful snapshot keeps its original timestamp and is marked stale. Automatic retries wait one minute. Use `--refresh` at any time. A passed reset never implies replenishment. JSON includes `source` (live, cached, stale or unavailable), `observedAt` and the available `remainingPercent`, `remaining`, `resetsAt` and `resetInSeconds` for each window. Recorded tokens cover local turns for the selected provider and cannot establish account quota.

### Chat tokens

The composer footer shows a compact total across resumes and provider handoffs. Hover over it, or focus it from the keyboard, to see input, output, cached input, uncached input and cache hit. The cache hit percentage appears only when input and cache counts cover every turn. When coverage is incomplete, the panel shows each metric's turn coverage.

The panel also shows average output tokens per second for completed turns with reported output tokens and a positive duration. This is an end-to-end turn average that includes provider startup and tool time, not model decode speed. JSON exposes it as `tokenUsage.outputRate`; no rate is shown when there are no qualifying turns. Run either command without contacting a provider.

    bun run commander task usage <task-id>
    bun run commander task usage <task-id> --json

Each turn contributes its reported total once. If that field is absent, Commander adds the input and output counts when both are available. Claude's separate cache reads and writes count toward input. Older records can only contribute the fields saved at the time. A display of `110 tokens · 4/5 turns` means four of the five turns supplied enough information to count. The fifth is excluded. Empty chats start at zero. A chat with turns but no usable counts shows an unavailable total. Both `task usage` and `task show` expose `tokenUsage` with `totalTokens`, `reportedTurns`, `turnCount`, per-metric coverage and `outputRate`.

## Per-home server

Each `VIBEINATOR_HOME` has one Commander server. The desktop app and every CLI command connect to it, so both see the same history and the same running turns. A client starts an on-demand server when none is running. It exits once idle. Use `commander server start` for a server that stays up, and `server status` or `server stop` to inspect or stop it. [docs/COMMANDER.md](docs/COMMANDER.md#per-home-server) covers discovery, authentication, and shutdown.

## Sessions, stop, recovery, and handoffs

Commander records the user request before provider dispatch and commits stream events before publishing them. SQLite history is authoritative. Native provider sessions are execution state.

- `chat` starts a fresh native session with the supplied prompt. It does not resume or replay prior history.
- `resume` uses only the latest turn's native session for the same task and provider. It sends only the new request.
- `handoff send` starts a fresh native session and adds current project and task summaries plus bounded history. Use it to switch back to a provider. The target provider receives the packet as the new session's context.
- Stop targets one turn ID. A separate CLI or desktop client can request Stop through the same database.
- After restart or owner loss, Commander records unfinished work for recovery and never replays its saved prompt or tools automatically. Uncertain delivery blocks further work until the user explicitly reconciles that turn with evidence.

For example:

    bun run commander stop <turn-id>
    bun run commander reconcile <turn-id> not-delivered "Observed that no provider process started"

Use only a resolution supported by what you observed. Reconciliation records the user's decision and evidence. It does not resend the old request.

Handoff packets preserve the exact current request and include separate project and task context plus up to 12 recent messages from the user or assistant. Recent messages are bounded to 2,000 characters each. Summary fields are bounded to 8,000 characters each. The complete serialized packet is bounded to 32,000 characters. Omitted history is marked in the packet. `handoff prepare <task-id>` previews and stores a packet without starting a provider.

## Automatic summaries and optional local Clef

Commander maintains separate revisioned project and task summaries from durable messages and events. It refreshes them after successful turns and relevant objective or status changes. It also refreshes current context before a handoff. A failed refresh keeps the last committed revision. Handoff context marks uncovered recent messages.

Set `COMMANDER_CLEF_URL` to opt in to an advisory local Clef classifier. The only accepted URL shape is HTTP on `localhost`, `127.0.0.1`, or `[::1]`, with the exact path `/v1/systemone` and no credentials, query, or fragment.

PowerShell:

    $env:COMMANDER_CLEF_URL = "http://127.0.0.1:11434/v1/systemone"

POSIX shell:

    export COMMANDER_CLEF_URL="http://127.0.0.1:11434/v1/systemone"

Clef receives a bounded, credential-redacted source excerpt to classify retention and category. It cannot change permissions, task status, completion, or provider dispatch. With no valid reachable local endpoint, Commander keeps candidate information conservatively and continues using its local fallback.

## Importing an offline Vibeinator database

The importer accepts Vibeinator database versions 141 through 147. If Vibeinator has already upgraded your database to version 148 or 149, Commander cannot import it. Keep the upgraded database intact. You can import an earlier supported backup, but it will only contain history through the backup date.

Before importing, stop the old app and provider processes and make an offline copy of the entire old data home, including SQLite sidecars and managed files. Use the copy as the source and keep it unchanged.

Point VIBEINATOR_HOME at a separate Commander home. Replace the source path below with the backed-up `userdata/state.sqlite` path:

    $env:VIBEINATOR_HOME = "$env:LOCALAPPDATA\Commander-import"
    bun run commander migrate "D:\offline-backup\userdata\state.sqlite" --json
    bun run commander project list --json

Import runs transactionally into `userdata/commander.sqlite` and leaves the source file untouched. It imports supported project/task history and selected summaries, events, sessions, usage, and handoff records. Imported native session IDs remain historical and cannot be resumed. Unfinished or ambiguous work is inert and requires review. Attachments and unsupported data are not reconstructed from the Commander database alone.

The importer verifies native payload coverage and checksums before decoding recognized text. It does not store opaque binary payloads. It removes or redacts recognized provider credentials from imported text and metadata. It does not migrate provider sign-in credentials. The offline source backup may still contain secrets, so keep it private.

If import fails, Commander rolls back the target transaction and preserves the source. To roll back a successful import, stop Commander and reopen the previous app against its original home or backup. Commander uses a separate database file. Do not copy it over the legacy database.

## Development and QA

Root scripts from the workspace package:

    bun run fmt:check
    bun run lint
    bun run typecheck
    bun run test
    bun run migrations:check
    bun run windows-runtime:check
    bun run build
    bun run smoke:desktop

Run the desktop smoke flow and capture PNGs at its named screen checkpoints on Windows.

```powershell
bun run screenshots:desktop
bun run screenshots:desktop --screen welcome --screen plan-comparison --screen recovery-dialog
node scripts/smoke-commander.mjs --list
```

Each capture run writes to a new `run-*` directory under `.smoke/screenshots/`. Pass `--output <directory>` to choose a different parent directory. The script captures the Electron window's rendered content after the relevant screen is ready. Both the smoke and capture runs use an isolated Commander home and fake provider and GitHub CLIs. When you select specific screens, the full smoke flow still runs and only those PNGs are saved.

To add a checkpoint, register its name in `screens` in [scripts/smoke-commander.mjs](scripts/smoke-commander.mjs) and call `capture(page, name)` after the screen's readiness check.

The desktop smoke and fixture tests provide local evidence. They do not prove a signed release or successful use of every installed provider. Windows process handling must be checked through the shared runtime boundary and the real desktop smoke flow.

## License and provenance

The Vibeinator repository retains the upstream MIT license and copyright notices. See [LICENSE](LICENSE) and [UPSTREAM.md](UPSTREAM.md).
