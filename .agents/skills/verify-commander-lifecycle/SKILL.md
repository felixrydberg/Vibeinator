---
name: verify-commander-lifecycle
description: "Formally verify Commander's durable project ownership, crash recovery, reconciliation, stop-before-submission, permission requests, and turn continuation protocol with TLA+/TLC. Use whenever changing crates/commander-core/src/dispatcher/ownership.rs or turns.rs (ownership leases, recovery, start_turn, stop, reconcile, unresolved-turn gate) or approvals.rs, crates/commander-core/src/storage/mod.rs (projects, turns, reconciliation, events schema), or crates/commander-core/src/process_runtime.rs (inspect_process)."
---

# Verify Commander Durable Turn Lifecycle

Formally model-check Commander's multi-client SQLite turn ownership, crash recovery, reconciliation, durable stop, permission requests, and turn continuation protocol using TLA+ (`tla2tools.jar` v1.7.4).

Read every TLC result with the pstack `/statechart` skill (pass the spec, config, and view files below so `/statechart` reports each broken invariant's shortest path in plain words or draws the state graph when all rules hold).

## Files

- Spec: `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.tla`
- TLC config: `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.cfg`
- Plain-English view (for `/statechart`): `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.view.mjs`
- Runner: `.agents/skills/verify-commander-lifecycle/spec/run-tlc.mjs`

## Sync Record and Coverage

- **Sync baseline:** `0b59d093c` plus the parallel chat change identified by the file hashes below.
- `CommanderTurnLifecycle.tla` follows one task on one execution root. Independent worktrees have separate leases.
- `ParallelChats.tla`, `ParallelChats.cfg`, and `ParallelChats.view.mjs` check how one Commander instance shares the lease across two chat tasks. An exclusive command runs alone. A second chat can join only under the same owner, with a different task and at most one workspace writer. The final departure releases the root. A durable Stop event applies only to its matching turn.
- The model was last checked against the TypeScript dispatcher at `8428b3bf9` (`apps/commander/src/dispatcher.ts`, `storage/store.ts`, `packages/shared/src/commanderProcessTree.ts`). Issue #47 ported that code to Rust without changing the protocol. Issue #55 added the permission request actions directly from the Rust code and reran TLC. The older actions have not been rechecked against Rust line by line. Recheck them against the functions below before relying on a result.
- `crates/commander-core/src/dispatcher/ownership.rs`
  - `dead` (isDeadOwner), `recover` (recoverAbandonedRoot), `recover_dead_owners_on_open`
  - `reserve` (acquireRootOwner, withRootOwner), `TurnSlot` drop (releaseRootOwner)
  - `stop` (requestStopForTurn), `reconcile` (reconcileTurn)
- `crates/commander-core/src/dispatcher/turns.rs`
  - `validate_source` (checkReconciledSource, ensureNoUnresolvedTurn), `start_turn` (insertTurnStart, startTurn, stop-before-submission check)
- `crates/commander-core/src/dispatcher/approvals.rs`
  - `Broker::request` (AskApproval), `answer_approval` (AnswerApproval), `close` (CloseApprovals, used by Stop, recovery and the end of a turn)
- `crates/commander-core/src/providers/mod.rs`: `converse` (ReplyToProvider).
- `crates/commander-core/src/storage/mod.rs`: schema migrations for projects, turns, events, reconciliation and `owner_leases`.
- `crates/commander-core/src/process_runtime.rs`: `inspect_process`.

### Does your change touch covered code?

Check whether your diff modifies any of the files above or adds a new code path that reads or writes `projects.owner_pid`, `projects.owner_token`, `projects.stop_requested_at`, `turns.delivery_state`, `turns.outcome`, `approvals`, `reconciliation`, or `turn.stop-requested` / `turn.finished` / `turn.reconciled` events.

- Run `git log -- crates/commander-core/src/dispatcher/ownership.rs crates/commander-core/src/dispatcher/turns.rs crates/commander-core/src/dispatcher/approvals.rs crates/commander-core/src/providers/mod.rs crates/commander-core/src/storage/mod.rs crates/commander-core/src/process_runtime.rs` and review changes since the Rust port.
- If none of those paths or columns changed, you do not need to update the model.

## Properties Verified

| Invariant                                 | Promise                                                                                                                                                                                                                           | Harm if broken                                                                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SingleOwnerMutualExclusion`              | At most one live client owns or executes work on an execution root at any time, even when `inspectProcess` returns `"unknown"`.                                                                                                   | Concurrent provider runs corrupt task history, interleave workspace edits, and duplicate sends.                                                    |
| `PersistBeforeDispatch`                   | Every provider invocation is preceded by a durable SQLite `turns` row in `delivery_state = "submitting"`.                                                                                                                         | A crash after dispatch leaves an invisible provider run with no durable record, breaking recovery.                                                 |
| `StopBeforeSubmissionNeverDispatches`     | A turn that receives a durable stop while `not-started` never invokes the provider and ends `not-delivered`.                                                                                                                      | Stopping a turn before dispatch still fires a live provider run with side effects.                                                                 |
| `NoDispatchWhileUnreconciled`             | No new turn can be prepared or dispatched while any earlier turn in the task is unresolved without a `reconciliation` row.                                                                                                        | Commander silently sends or builds on top of an unknown provider run, duplicating work or edits.                                                   |
| `ReconciledTurnMatchesDecision`           | Once a user reconciles a turn, its stored `delivery_state` and `outcome` remain consistent with that reconciliation and are never reverted to `uncertain` by crash recovery.                                                      | A later crash silently corrupts an already-reconciled turn back to `uncertain`, contradicting `reconciliation`.                                    |
| `NoFreshStartAfterDeliveredReconcile`     | After a turn is reconciled as `delivered` (null outcome), the next turn must be `turns.resume` or `turns.handoff`, never a fresh `turns.start`.                                                                                   | A fresh turn bypasses `RESUME_OR_HANDOFF_REQUIRED` and duplicates or splits an already-delivered prompt.                                           |
| `CompletedContinuationUnblocksFreshStart` | Completing a `turns.resume` or `turns.handoff` after a `delivered` reconciliation unblocks future fresh `turns.start` commands on that task.                                                                                      | The task becomes permanently unable to accept `turns.start` forever, pointing at a stale earlier turn that can no longer be resumed or handed off. |
| `AllowNeedsStoredDecision`                | A provider hears "allowed" only after a stored allow from the user or a rule.                                                                                                                                                     | An action runs without anyone allowing it.                                                                                                         |
| `PendingOnlyWhileRunning`                 | A request is pending only until its turn is stopped, recovered or finished. After a crash it stays pending until recovery, but nobody can answer it while its owner is known to be dead.                                          | A stopped, recovered or finished turn can still be approved.                                                                                       |
| `ClosedApprovalsNeverChange`              | The first decision and who made it stand. This is an action property under `PROPERTY`. The model does not record whether an allow was `allow-once` or `allow-thread`, or its effect on later requests. The Rust tests cover both. | A second client, Stop or a restart reverses an answer.                                                                                             |
| TLC deadlock check                        | No reachable nonterminal state has no enabled next action; `AllClientsCrashed` provides terminal stuttering after every client dies.                                                                                              | A live client can become permanently unable to acquire ownership, recover, reconcile, or proceed.                                                  |

## Run the Check

1. Ensure pinned `tla2tools.jar` v1.7.4 (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) is present at `.tools/tla2tools-1.7.4.jar` (or set `TLA2TOOLS` to its path) and Java 17+ is available (or set `JAVA`).
2. Run TLC directly:

```sh
node .agents/skills/verify-commander-lifecycle/spec/run-tlc.mjs
node .agents/skills/verify-commander-lifecycle/spec/run-tlc.mjs --spec .agents/skills/verify-commander-lifecycle/spec/ParallelChats.tla --config .agents/skills/verify-commander-lifecycle/spec/ParallelChats.cfg
```

3. Repeat the chart check for each spec with its matching config and view. Use the pstack `/statechart` skill on `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.tla` with config `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.cfg` and view `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.view.mjs` to inspect every broken rule's shortest path in plain words (or the full statechart when every rule holds). Always send `/statechart` output to a scratch directory outside the repo.

## Interpreting Results: Real Bug vs. Modeling Error

TLC checks the TLA+ model, not TypeScript directly. When an invariant fails:

1. **Read the shortest counterexample path** via `/statechart`.
2. **Check every step against the real code** in the Rust files listed above.
3. **Replay the exact step sequence against the Rust `Commander`** in a temporary `VIBEINATOR_HOME` outside the repo (using fake provider executables and an isolated SQLite home, never production state):
   - If every step executes in the real code and reaches the same bad state, **it is a real bug**. Report the counterexample in the code's words and the harm. Never weaken the property or model to make it pass.
   - If a step in the counterexample cannot happen in the real code (for example, a guard or SQLite transaction boundary was omitted from the TLA+ action), **it is a modeling error**. Fix the TLA+ model to match the real code and rerun.

## Known Baseline Findings at Sync Point

TLC explored 1,907,792 distinct states in 36 seconds with permission requests included. All ten invariants, the action property and the deadlock check passed. Three scratch breaks were caught: answering a closed request, Stop leaving a request pending, and recovery leaving a request pending. Before permission requests the model had 30,500 states, and a scratch model disabling the later-completion exception violated `CompletedContinuationUnblocksFreshStart` after 12 steps.

The parallel model explored 145 states. All five invariants and the deadlock check passed. A scratch model that released ownership on every departure failed after two chats joined and one left.

Recovery excludes reconciled rows. A delivered resolution still requires Resume or Handoff. Once a later continuation completes, fresh requests are allowed again. Keep the regression in the Rust dispatcher tests and preserve all invariants.

## Updating the Verification After an Intended Code Change

1. Update `CommanderTurnLifecycle.tla` from the code so every atomic SQLite transaction maps to one TLA+ action and every guard matches the TypeScript/SQL. Do not shape the model to make a failing property pass.
2. Change an invariant only if the product promise changed on purpose (cite the doc/test/commit evidence).
3. Rerun `run-tlc.mjs` and `/statechart`.
4. **Prove the updated check can still fail:** temporarily break the guard in a scratch copy of the model (or a temporary scratch change in `dispatcher.ts` + model) and confirm TLC catches it, then revert the scratch break.
5. Only after confirming the model describes the current code and passes (or fails only on documented findings), update the **Sync Record and Coverage** section above (commit hash, file SHA-256 hashes, line ranges, and baseline findings).

## Scope, Bounds, and Assumptions

- **Parallel model bounds:** Two instances, two tasks and one root. The model tracks reservations, turn preparation, durable Stop events, cancellation from those events and release. It forgets finished calls. Crash recovery and delivery are checked separately in the single-task model.
- **Single-task bounds:** 2 concurrent clients (`Clients = {"c1", "c2"}`), 1 project, 1 task, up to 2 turns (`MaxTurns = 2`).
- **What is verified:** Every interleaving within those bounds of lease acquisition/release, `inspectProcess` returning `"alive" | "unknown" | "dead"`, client crashes at any point while holding a lease, `recoverDeadOwnersOnOpen`, `recoverAbandonedRoot`, `insertTurnStart`, durable cross-client `requestStopForTurn`, `stopBeforeSubmission`, provider dispatch and terminal classification (`completed`, `spawn_error`, `uncertain`), `reconcileTurn` (`not-delivered`, `delivered`, `resolved`), one permission request per turn (asked, answered by either client, settled by a rule, stopped or expired), and `turns.start` vs `turns.resume`/`turns.handoff` guards.
- **What is assumed / left out:**
  - SQLite `BEGIN IMMEDIATE` transactions are assumed atomic and serializable.
  - The stop check and transition to submitting share one SQLite transaction. Workflow planning, quota evidence, model selection and checkpoint content are tested separately. Each provider invocation enters through the modeled turn guards.
  - `lease.timer` heartbeat loss (`updated.changes !== 1`), caller `AbortSignal` timing, provider streaming deltas (`text_delta` / `usage` / `session`), idempotent `requestId` replay, summary refresh, multi-task ordering inside one project, and OS PID reuse after process death are outside this model.
  - Only `MaxTurns = 2` is checked exhaustively; properties across 3+ turns rely on structural symmetry of `EnsureNoUnresolvedTurn` and `RecoveredDelivery`.
