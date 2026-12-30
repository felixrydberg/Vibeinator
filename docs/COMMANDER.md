# Commander replacement plan

The starting point is Vibeinator at `38a6e2bb12562feda662b274b9731705b0e3c7a6`.
The change carries a high risk of data loss or duplicate sends. Keep the old product until
a populated offline import, recovery tests, and both new entry points work in disposable homes.

## Local Docker Sandboxes

The CLI asks the server for a task worktree. It calls the standalone `sbx` CLI through the Rust process runtime. Standalone `task sandbox exec` commands and output stay outside the desktop RPC interface and chat history. Commander passes the task worktree as the only workspace. It does not import provider credentials or mount the Commander data directory.

Commander core owns lifecycle decisions and validates the worktree and settings. The internal `SandboxRuntime` interface separates those decisions from the commands used to manage a VM. The only installed adapter is `SbxRuntime`. Older records without a runtime ID belong to `sbx`. Commander refuses to operate on a record assigned to another runtime.

Each sandbox uses a random name. Commander saves that identity, runtime ID, template and ports under `VIBEINATOR_HOME/sandboxes` before launch. A file lock excludes rebuilds and removal during commands. Other clients can still check status and stop the sandbox. Archive checks every related worktree before removing any. If a VM disappears, `status` reports `missing` and the user can request `rebuild`. Commander never replays a command on restart.

The dispatcher holds a shared sandbox lock for each turn. The guest adapter uses the existing provider protocol, permission flags, event committer and cancellation monitor through `sbx exec -i`. Only the current dispatch payload and permission replies travel over stdin. SQLite, credentials and the rest of the Commander home stay on the host. Native session files stay in the VM. Resume checks the inspected VM UUID against the source turn. A rebuilt VM needs a handoff even if its name is unchanged.

Built-in agent kits require matching Docker proxy secret metadata. Custom images must supply the guest CLI and pass its authentication check. Commander never installs packages from repository instructions. Automatic workflow quota fallback is unavailable in a sandbox because host quota does not establish guest quota. Stop terminates the transport and verifies VM shutdown. Unconfirmed delivery still requires reconciliation.

See [local sandbox commands](../README.md#run-a-thread-in-a-local-docker-sandbox).

## Ownership

Each project has a local root and tasks. A task owns an objective, a status, ordered messages,
and a sequence of turns. Each turn records the provider, model, session reference, exact dispatch,
delivery state, and outcome. A provider result ends a turn. Only a user changes task completion.

Select **Set up pstack** when creating a desktop project to preselect **Use pstack guidance**
for new Feature and Bug threads. You can clear it for one thread without changing the project
default. Existing projects keep guidance off by default.

Creating a project with **Set up pstack** selected, or turning it on for an existing one, also starts a workspace-write **Set up pstack**
thread, which you can stop. It runs the installed setup-pstack skill and adds a missing AGENTS.md
and verify skill. It needs pstack installed for at least one provider. When pstack is installed and
the folder already has AGENTS.md and a `verify-*` skill, the dialog says it is
already set up and no thread starts.

Choosing a local folder in **Create a project** fills an empty GitHub repository field from that
checkout's `origin` or `upstream` GitHub remote. If the folder is new or empty and a repository is
entered, creating the project first clones it there with `gh repo clone`. Existing files are never
overwritten or pulled. With **Set up pstack** selected, the setup thread then works in the cloned
code, including any instructions in it. Clear the box for a repository you do not trust.

The Rust `commander` binary owns all application logic. One server per `VIBEINATOR_HOME` runs
the command dispatcher. The CLI and the Electron host are both clients of that server. The
sandboxed renderer receives a narrow preload API. Correlate requests and committed stream events
by ID. Stop targets a specific turn. Reopening a task reads committed history.

SQLite transactions (`owner_leases`) admit one owner
per `(project_id, execution_root)` — either the project root or a task's isolated worktree under
`VIBEINATOR_HOME/worktrees/<project-id>/<task-id>`. Within one Commander instance, regular
chats on distinct tasks can share that lease. Only one chat per root can have write
access (`auto` or `workspace-write`). Use separate worktrees for simultaneous writers. Workflow runs retain exclusive
access to their execution root. Hold the lease until the last chat exits.
Persist stop requests by turn ID for that owner to observe
across clients. Never signal a PID from storage. Detect abandoned owners conservatively. Do not
equate an unreadable process with a dead one. Block uncertain work until the user reconciles it.
Never replay a saved prompt or tool call.

Keep protocol types in crates/commander-protocol, with matching TypeScript parsers in
packages/contracts for the desktop host. Keep executable resolution, process planning, spawn and
teardown in crates/commander-core `process_runtime` and, for the desktop host, packages/shared. Keep provider commands, authorization,
native IDs, terminal evidence, and usage in adapters. Exclude credentials before storage or
publication. The decision engine classifies bounded text. It cannot change permissions or
status. Refresh task and project knowledge separately. On failure retain the last committed
revision and label bounded uncovered text in handoff context.

## Per-home server

The server code lives in crates/commander-server and the CLI in crates/commander-cli.

- **Identity.** The home is the canonical `VIBEINATOR_HOME` path. Its home ID is the first 32
  hex characters of the SHA-256 of that path. Runtime files live in `VIBEINATOR_HOME/runtime/`.
- **Election.** The server that creates `runtime/server.lock` with an exclusive create wins.
  Others connect to it. A stale lock is removed only when its process is reported dead and its
  socket is unreachable. An unreadable process counts as alive. A stored PID is never signaled.
- **Discovery.** `server.json` holds metadata and the transport path, never the token.
  `server.token` holds the per-instance token. Both are written atomically.
- **Transport.** Windows uses a named pipe that rejects remote clients. POSIX uses a Unix socket
  in a `0700` runtime directory, with `0600` files. On Windows the runtime files inherit the
  ACL of the home directory and the pipe uses the default DACL. Treat the token, not the file
  mode, as the access check there.
- **Authentication.** A client must send `hello` with the protocol version, home ID and token
  within the authentication timeout. The token comparison is constant time.
- **Events.** Each connection has a bounded event queue. A slow client loses its oldest events
  and receives `events.dropped`. It never stalls the dispatcher or other clients. Results and
  control frames are never dropped.
- **Lifecycle.** `on-demand` servers exit once idle, or on `shutdown` with `ifIdle` when no other
  client or request remains. `daemon` servers stay until an explicit stop. Shutdown closes the
  listener, closes the dispatcher, then removes metadata, token, socket and the lock last.
- **Disconnects.** A client whose connection drops fails its in-flight requests with
  `SERVER_DISCONNECTED` and never resends them. The next request reconnects or starts a server.
  Recovery then marks unfinished turns uncertain until `turns.reconcile`.

CLI commands:

    commander server start [--idle-ms <ms>]
    commander server run [--lifecycle daemon|on-demand] [--idle-ms <ms>]
    commander server status
    commander server stop

Other commands connect to the running server or start an on-demand one. `migrate` refuses
while a server runs or when the lock is unreadable.

## Usage and chat accounting

The dispatcher shares a five-minute quota snapshot between the desktop and CLI clients.
Each provider adapter selects the quota fields to save. Snapshot reads check the configured
executable, profile location and file-backed login metadata. No credential contents enter
the cache. A failed refresh preserves the reading and observation time. An expired window
requires a new provider report before Commander can show replenishment.

Chat totals use the existing per-turn token records, independently of quota snapshots or
native session IDs. Schema 9 adds a partial index on task, turn and metric for token reads.
The migration leaves earlier token rows intact, including imported Vibeinator totals.

## Permission requests

Each adapter keeps a two-way connection for the turn: `codex app-server`, `agy acp`, and Claude's
`--permission-prompt-tool stdio`. It translates the provider's request and answer. The dispatcher
owns every decision in `dispatcher/approvals.rs`.

Schema 17 adds the `approvals` table. The turn owner saves a request before publishing it and reads
the stored decision before replying to the provider. Any client can answer. A conditional update on
the pending row makes the first answer final. Stop closes pending rows in the same transaction as
its stop event, so a request that arrives afterwards is already declined. Recovery, server shutdown
and the end of a turn expire pending rows. The original request stays in the owner's memory. Only
the redacted command or path is stored, and a redacted request cannot become a thread rule. A rule given inside the provider's sandbox does
not cover the same command outside it. A rule also applies only to turns with the same task sandbox
identity as the turn that granted it, or to host turns if it was granted on the host.

Only a user answer, a stored thread rule or the skill-folder rule can allow a saved request. A
database constraint enforces this. The one other allow is a hidden turn reading its own project,
which is not saved. Provider "always allow" options are never used.

Hidden planners and panel seats cannot ask. They may read their own project, ignored files such as
`.env` included, and the skill-folder rule also covers `~/.agents/pstack-models.md` for them. Antigravity ends a turn when a
command is declined, so these turns are told to use file tools, and one that stops at a refusal is
failed. A plan with no reply is failed and carries the reason. Antigravity reports a spent quota as reply text
and then succeeds, so a reply that ends with that notice fails the turn too.

A turn that asked for permission counts as delivered, because only a provider that received the prompt
can ask. Stopping it while it waits therefore needs no reconciliation.

In the `auto` profile the provider reviews its own actions, so most of them never become a Commander
request. The requests it does pass on follow the rules above. **Build** threads and workflow
implementation turns use `auto`. Schema 18 adds it to the allowed profiles. The profile is sent with
every turn, so a change between messages also applies to a resumed provider session.

## Guided workflows

Schema 10 stores workflow state, proposal task membership and request receipts. The visible task switches to the selected planner atomically with preparation of the first implementation turn. This preserves the selected session's ownership and working directory. Task usage on the visible thread aggregates every linked proposal, synthesis, implementation and review. Sibling tasks remain addressable by ID for inspection and worktree management.

Archiving a thread removes its worktree and its planner threads' worktrees. It refuses if any is dirty, and deletes a task branch only when Git considers it merged. Unarchiving does not recreate a worktree.

Provider execution goes through the same durable turn path as chat. A matching planner resumes with a short instruction. A different route gets a new handoff packet with the approved proposal. Each handoff must still reference the latest turn. Workflow checkpoint text includes reported progress, cached input when available and a bounded Git status on quota failure. Treat this text as evidence from the provider. It cannot grant permissions or select a route.

Only explicitly approved implementation turns can write. A completed continuation after delivered reconciliation releases the fresh-start restriction. Recovery preserves prior decisions. Stop and the transition to submitting share an atomic SQLite check. Reopening the app never submits incomplete plans.

## Migration and rollback

1. Stop Vibeinator. Keep an offline backup of the whole home, including managed files and any
   SQLite sidecars. Use a consistent snapshot of `userdata/state.sqlite`.
2. Read a supported source without upgrading it. Import into a separate Commander database
   under `VIBEINATOR_HOME`, which defaults to `~/.vibeinator`. Never initialize the legacy file
   as a Commander database. Reject unknown versions and conflicts.
3. Map live project and thread identities, assembled message text including streaming chunks,
   goals, session references, and valid summary heads. Preserve history and evidence separately
   from executable configuration. Ignore secrets and never follow a stored file path.
   Keep interrupted or ambiguous deliveries inert. An imported session reference is historical.
4. Verify record counts, exact text, integrity, foreign keys, search, and reopen. Roll back
   the entire import on failure. Keep the source backup for native records, attachments,
   and fields outside Commander. For rollback, stop Commander and reopen the original
   Vibeinator home with the previous version. Later Commander writes stay in its own file.

## Review stages

1. Inspect the old ownership and storage contracts. Record the migration and backout plan.
2. Build the new store, import fixtures, provider adapters, and command dispatcher in separate
   paths. Prove persistence before dispatch and journal writes before stream publication.
3. Exercise summaries, failed refresh, provider changes, cancellation, and recovery with fixtures.
4. Connect Electron to Commander. Verify both interfaces against an isolated home.
5. Remove obsolete tracked product files and dependencies. Keep license notices.
6. Run formatting, lint, type checks, Vitest, migration and Windows boundary checks. Distinguish
   fixture evidence, installed CLI probes, and packaged execution in the report.
