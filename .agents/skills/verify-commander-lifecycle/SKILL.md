---
name: verify-commander-lifecycle
description: "Formally verify Commander's durable project ownership, crash recovery, reconciliation, stop-before-submission, and turn continuation protocol with TLA+/TLC. Use whenever changing apps/commander/src/dispatcher.ts (ownership leases, recovery, startTurn, requestStopForTurn, reconcileTurn, ensureNoUnresolvedTurn), apps/commander/src/storage/store.ts (projects, turns, reconciliation, events schema), or packages/shared/src/commanderProcessTree.ts (inspectProcess)."
---

# Verify Commander Durable Turn Lifecycle

Formally model-check Commander's multi-client SQLite turn ownership, crash recovery, reconciliation, durable stop, and turn continuation protocol using TLA+ (`tla2tools.jar` v1.7.4).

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
- `apps/commander/src/dispatcher.ts` (SHA-256 `0f46d0bc34833c0ee02a3440979decda4e4c225c437f00e1538f13b540ed4751`)
  - `isDeadOwner` (407), `isUnresolved` (559), `ensureNoUnresolvedTurn` (567)
  - `insertTurnStart` (845), `requestStopForTurn` (1138)
  - `recoverAbandonedRoot` (1222), `recoverDeadOwnersOnOpen` (1275)
  - `acquireRootOwner` (1308), `releaseRootOwner` (1419), `withRootOwner` (1434)
  - `checkReconciledSource` (1583), `startTurn` (1598), `reconcileTurn` (2077), `openCommander` (3138)
- `apps/commander/src/storage/store.ts` (SHA-256 `08ba946336301a781475f107b1315df48e36f05df7d670be665c1e7c0481cea2`)
  - Project ownership (63–80), turns (95–114), events (134–155), reconciliation (157–165), root leases (370–382), transactions (756 onward).
- `packages/shared/src/commanderProcessTree.ts` (SHA-256 `ce7a0949fa02918ca8540925735ee9d8c86f37dc930ec0f6d8e01f42a8d2fd59`), `inspectProcess` (20–31).

### Does your change touch covered code?

Check whether your diff modifies any of the files above or adds a new code path that reads or writes `projects.owner_pid`, `projects.owner_token`, `projects.stop_requested_at`, `turns.delivery_state`, `turns.outcome`, `reconciliation`, or `turn.stop-requested` / `turn.finished` / `turn.reconciled` events.

- Compare the current SHA-256 of the three files above (or `git diff <sync-commit> -- apps/commander/src/dispatcher.ts apps/commander/src/storage/store.ts packages/shared/src/commanderProcessTree.ts` once committed).
- If none of those paths or columns changed, you do not need to update the model.

## Properties Verified

| Invariant                                 | Promise                                                                                                                                                                      | Harm if broken                                                                                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SingleOwnerMutualExclusion`              | At most one live client owns or executes work on an execution root at any time, even when `inspectProcess` returns `"unknown"`.                                              | Concurrent provider runs corrupt task history, interleave workspace edits, and duplicate sends.                                                    |
| `PersistBeforeDispatch`                   | Every provider invocation is preceded by a durable SQLite `turns` row in `delivery_state = "submitting"`.                                                                    | A crash after dispatch leaves an invisible provider run with no durable record, breaking recovery.                                                 |
| `StopBeforeSubmissionNeverDispatches`     | A turn that receives a durable stop while `not-started` never invokes the provider and ends `not-delivered`.                                                                 | Stopping a turn before dispatch still fires a live provider run with side effects.                                                                 |
| `NoDispatchWhileUnreconciled`             | No new turn can be prepared or dispatched while any earlier turn in the task is unresolved without a `reconciliation` row.                                                   | Commander silently sends or builds on top of an unknown provider run, duplicating work or edits.                                                   |
| `ReconciledTurnMatchesDecision`           | Once a user reconciles a turn, its stored `delivery_state` and `outcome` remain consistent with that reconciliation and are never reverted to `uncertain` by crash recovery. | A later crash silently corrupts an already-reconciled turn back to `uncertain`, contradicting `reconciliation`.                                    |
| `NoFreshStartAfterDeliveredReconcile`     | After a turn is reconciled as `delivered` (null outcome), the next turn must be `turns.resume` or `turns.handoff`, never a fresh `turns.start`.                              | A fresh turn bypasses `RESUME_OR_HANDOFF_REQUIRED` and duplicates or splits an already-delivered prompt.                                           |
| `CompletedContinuationUnblocksFreshStart` | Completing a `turns.resume` or `turns.handoff` after a `delivered` reconciliation unblocks future fresh `turns.start` commands on that task.                                 | The task becomes permanently unable to accept `turns.start` forever, pointing at a stale earlier turn that can no longer be resumed or handed off. |
| TLC deadlock check                        | No reachable nonterminal state has no enabled next action; `AllClientsCrashed` provides terminal stuttering after every client dies.                                         | A live client can become permanently unable to acquire ownership, recover, reconcile, or proceed.                                                  |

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
2. **Check every step against the real code** in `apps/commander/src/dispatcher.ts`, `apps/commander/src/storage/store.ts`, and `packages/shared/src/commanderProcessTree.ts`.
3. **Replay the exact step sequence against `openCommander`** in a temporary `VIBEINATOR_HOME` outside the repo (using fake `probeProvider` / `runProvider` and an isolated SQLite home, never production state):
   - If every step executes in the real code and reaches the same bad state, **it is a real bug**. Report the counterexample in the code's words and the harm. Never weaken the property or model to make it pass.
   - If a step in the counterexample cannot happen in the real code (for example, a guard or SQLite transaction boundary was omitted from the TLA+ action), **it is a modeling error**. Fix the TLA+ model to match the real code and rerun.

## Known Baseline Findings at Sync Point

TLC and statechart explored 30,500 distinct states. All eight invariants and the deadlock check passed. A scratch model disabling the later-completion exception violated `CompletedContinuationUnblocksFreshStart` after 12 steps.

The parallel model explored 145 states. All five invariants and the deadlock check passed. A scratch model that released ownership on every departure failed after two chats joined and one left.

Recovery excludes reconciled rows. A delivered resolution still requires Resume or Handoff. Once a later continuation completes, fresh requests are allowed again. Keep the regression in `apps/commander/src/lifecycle.test.ts` and preserve all invariants.

## Updating the Verification After an Intended Code Change

1. Update `CommanderTurnLifecycle.tla` from the code so every atomic SQLite transaction maps to one TLA+ action and every guard matches the TypeScript/SQL. Do not shape the model to make a failing property pass.
2. Change an invariant only if the product promise changed on purpose (cite the doc/test/commit evidence).
3. Rerun `run-tlc.mjs` and `/statechart`.
4. **Prove the updated check can still fail:** temporarily break the guard in a scratch copy of the model (or a temporary scratch change in `dispatcher.ts` + model) and confirm TLC catches it, then revert the scratch break.
5. Only after confirming the model describes the current code and passes (or fails only on documented findings), update the **Sync Record and Coverage** section above (commit hash, file SHA-256 hashes, line ranges, and baseline findings).

## Scope, Bounds, and Assumptions

- **Parallel model bounds:** Two instances, two tasks and one root. The model tracks reservations, turn preparation, durable Stop events, cancellation from those events and release. It forgets finished calls. Crash recovery and delivery are checked separately in the single-task model.
- **Single-task bounds:** 2 concurrent clients (`Clients = {"c1", "c2"}`), 1 project, 1 task, up to 2 turns (`MaxTurns = 2`).
- **What is verified:** Every interleaving within those bounds of lease acquisition/release, `inspectProcess` returning `"alive" | "unknown" | "dead"`, client crashes at any point while holding a lease, `recoverDeadOwnersOnOpen`, `recoverAbandonedRoot`, `insertTurnStart`, durable cross-client `requestStopForTurn`, `stopBeforeSubmission`, provider dispatch and terminal classification (`completed`, `spawn_error`, `uncertain`), `reconcileTurn` (`not-delivered`, `delivered`, `resolved`), and `turns.start` vs `turns.resume`/`turns.handoff` guards.
- **What is assumed / left out:**
  - SQLite `BEGIN IMMEDIATE` transactions are assumed atomic and serializable.
  - The stop check and transition to submitting share one SQLite transaction. Workflow planning, quota evidence, model selection and checkpoint content are tested separately. Each provider invocation enters through the modeled turn guards.
  - `lease.timer` heartbeat loss (`updated.changes !== 1`), caller `AbortSignal` timing, provider streaming deltas (`text_delta` / `usage` / `session`), idempotent `requestId` replay, summary refresh, multi-task ordering inside one project, and OS PID reuse after process death are outside this model.
  - Only `MaxTurns = 2` is checked exhaustively; properties across 3+ turns rely on structural symmetry of `EnsureNoUnresolvedTurn` and `RecoveredDelivery`.
