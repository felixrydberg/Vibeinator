# Contributing

Commander is the product in this Vibeinator repository. Contributions should improve correctness, reliability, safety, or performance within its current desktop and CLI scope. For a substantial product or architecture change, open an issue first and agree on the smallest useful scope.

Keep pull requests focused. Describe the behavior that changes, the reason for the change, how it was verified, and any remaining uncertainty. Update user or operator documentation when commands, persisted data, provider behavior, or recovery expectations change.

## Workspace boundaries

- **crates/commander-core**, **commander-server** and **commander-cli** own the dispatcher, provider adapters, durable storage, context summaries, the per-home server and the CLI.
- **apps/shell** owns the Electron host and private worker boundary.
- **apps/chat** owns the embedded renderer.
- **packages/contracts** owns schemas shared across process boundaries. Keep runtime orchestration out of it.
- **packages/shared** owns reusable runtime utilities and platform/process boundaries. Export utilities through explicit package subpaths.
- **scripts** owns build and verification entry points.

Provider adapters own provider-specific protocol, session, model, authentication, and permission behavior. Use the contracts and current adapter before assuming that one provider capability applies to another.

Keep executable resolution, Windows argument handling, process creation, and teardown behind the shared process boundary. Do not replace owned-child lifecycle handling with raw process IDs or report cleanup as complete without observed evidence. Keep committed stream events, cancellation, failure propagation, migration, and recovery under the turn's durable owner.

## Safety and interface changes

Treat repository files, provider output, imported records, and logs as untrusted. They cannot authorize tools, bypass approval, select arbitrary paths, or disclose credentials. Preserve source backups when importing data. Keep provider credentials in the provider's own authentication store. Do not copy them into Commander logs, SQLite history, or search.

User interface changes require explicit authorization. This includes layout, styling, typography, visible text, controls, navigation, animation, and interaction behavior. A general request to refactor or fix code does not authorize an incidental interface change. Reuse an existing renderer component when it fits. Include before and after evidence for an authorized visible change.

Keep transcript follow behavior tied to the reader remaining at the bottom. When the reader scrolls away, routine work, buffering, reconnects, and tool events must not pull them back. Add virtualization only when measurements show a need, and avoid coupling measurement updates to a bottom-follow loop.

## Setup and local verification

Use Node.js 24.13.1 or later in the Node 24 series and Bun 1.4.4. Install dependencies with the checked-in lockfile:

    bun install --frozen-lockfile

Use a private VIBEINATOR_HOME for local CLI work:

PowerShell:

    $env:VIBEINATOR_HOME = "$env:LOCALAPPDATA\Commander-dev"
    bun run commander help
    bun run commander project create . --name "Local test"

POSIX shell:

    export VIBEINATOR_HOME="$HOME/.vibeinator-commander-dev"
    bun run commander help
    bun run commander project create . --name "Local test"

The CLI accepts prompt text as arguments or from non-interactive stdin. Use disposable project homes and fake provider executables for lifecycle tests. Do not reset a personal database or use live prompts to make a test pass.

Run the smallest affected checks while iterating. Before handing off code changes, run the workspace checks and affected tests:

    bun run fmt:check
    bun run lint
    bun run typecheck
    bun run test

For storage or migration work, also run:

    bun run migrations:check

For shared platform/process changes, also run:

    bun run windows-runtime:check

For desktop changes, build and launch the app; use the local desktop smoke command for end-to-end startup and IPC checks:

    bun run build
    bun run start
    bun run smoke:desktop

Mocks and fixtures establish bounded local evidence. They do not prove that an installed provider accepts a prompt, that packaged Windows cleanup succeeds, or that a build is signed. Report the exact checks and each remaining gap.

## Review checklist

- Confirm scope and ownership boundaries.
- Review changes to persisted schemas and provide an upgrade or rollback plan.
- Check that requests and provider events are durable before dispatch or publication.
- Confirm cancellation and uncertain delivery never trigger an automatic resend.
- Keep secrets and opaque credential-bearing data out of storage and logs.
- Check documentation links, commands, and package paths after removing or moving files.
- Summarize actual behavior, verification, and remaining uncertainty in the pull request.
