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

- **Sync commit:** `38a6e2bb12562feda662b274b9731705b0e3c7a6` (working tree on top of `HEAD` where the covered Commander files were untracked/uncommitted; exact file digests below)
- The model follows a single execution root. Independent worktrees have separate leases.
- `apps/commander/src/dispatcher.ts` (SHA-256 `845ae90d9477c6d8e31263605aae75002c11f2f659fae42498f254ea52aadb2c`)
  - `isDeadOwner` (332–335), `isUnresolved` (484–490), `ensureNoUnresolvedTurn` (492–531)
  - `insertTurnStart` (707–795), `requestStopForTurn` (929–1010)
  - `recoverAbandonedRoot` (1012–1063), `recoverDeadOwnersOnOpen` (1065–1096)
  - `acquireRootOwner` (1098–1211), `releaseRootOwner` (1213–1226), `withRootOwner` (1228–1242)
  - `checkReconciledSource` (1340–1353), `startTurn` (1355–1710), `reconcileTurn` (1823–1897)
- `apps/commander/src/storage/store.ts` (SHA-256 `16a335f64db124c18f87d7892dec2a6145c452f15e7ad0b4df77e1755954292e`)
  - Project ownership (63–80), turns (95–114), events (134–155), reconciliation (157–165), root leases (370–382), transactions (722–751).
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
| `NoDeadlock`                              | The protocol never stalls while at least one client is alive (`AllClientsCrashed` handles the all-dead end state).                                                           | Clients become permanently unable to acquire ownership, recover, reconcile, or proceed.                                                            |

## Run the Check

1. Ensure pinned `tla2tools.jar` v1.7.4 (SHA-256 `936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88`) is present at `.tools/tla2tools-1.7.4.jar` (or set `TLA2TOOLS` to its path) and Java 17+ is available (or set `JAVA`).
2. Run TLC directly:

```sh
node .agents/skills/verify-commander-lifecycle/spec/run-tlc.mjs
```

3. Use the pstack `/statechart` skill on `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.tla` with config `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.cfg` and view `.agents/skills/verify-commander-lifecycle/spec/CommanderTurnLifecycle.view.mjs` to inspect every broken rule's shortest path in plain words (or the full statechart when every rule holds). Always send `/statechart` output to a scratch directory outside the repo.

## Interpreting Results: Real Bug vs. Modeling Error

TLC checks the TLA+ model, not TypeScript directly. When an invariant fails:

1. **Read the shortest counterexample path** via `/statechart`.
2. **Check every step against the real code** in `apps/commander/src/dispatcher.ts`, `apps/commander/src/storage/store.ts`, and `packages/shared/src/commanderProcessTree.ts`.
3. **Replay the exact step sequence against `openCommander`** in a temporary `VIBEINATOR_HOME` outside the repo (using fake `probeProvider` / `runProvider` and an isolated SQLite home, never production state):
   - If every step executes in the real code and reaches the same bad state, **it is a real bug**. Report the counterexample in the code's words and the harm. Never weaken the property or model to make it pass.
   - If a step in the counterexample cannot happen in the real code (for example, a guard or SQLite transaction boundary was omitted from the TLA+ action), **it is a modeling error**. Fix the TLA+ model to match the real code and rerun.

## Known Baseline Findings at Sync Point

TLC and statechart explored 30,500 distinct states. All eight invariants and the deadlock check passed. A scratch model disabling the later-completion exception violated `CompletedContinuationUnblocksFreshStart` after 12 steps.

Recovery excludes reconciled rows. A delivered resolution still requires Resume or Handoff. Once a later continuation completes, fresh requests are allowed again. Keep the regression in `apps/commander/src/lifecycle.test.ts` and preserve all invariants.

## Updating the Verification After an Intended Code Change

1. Update `CommanderTurnLifecycle.tla` from the code so every atomic SQLite transaction maps to one TLA+ action and every guard matches the TypeScript/SQL. Do not shape the model to make a failing property pass.
2. Change an invariant only if the product promise changed on purpose (cite the doc/test/commit evidence).
3. Rerun `run-tlc.mjs` and `/statechart`.
4. **Prove the updated check can still fail:** temporarily break the guard in a scratch copy of the model (or a temporary scratch change in `dispatcher.ts` + model) and confirm TLC catches it, then revert the scratch break.
5. Only after confirming the model describes the current code and passes (or fails only on documented findings), update the **Sync Record and Coverage** section above (commit hash, file SHA-256 hashes, line ranges, and baseline findings).

## Scope, Bounds, and Assumptions

- **Bounds:** 2 concurrent clients (`Clients = {"c1", "c2"}`), 1 project, 1 task, up to 2 turns (`MaxTurns = 2`).
- **What is verified:** Every interleaving within those bounds of lease acquisition/release, `inspectProcess` returning `"alive" | "unknown" | "dead"`, client crashes at any point while holding a lease, `recoverDeadOwnersOnOpen`, `recoverAbandonedProject`, `insertTurnStart`, durable cross-client `requestStopForTurn`, `stopBeforeSubmission`, provider dispatch and terminal classification (`completed`, `spawn_error`, `uncertain`), `reconcileTurn` (`not-delivered`, `delivered`, `resolved`), and `turns.start` vs `turns.resume`/`turns.handoff` guards.
- **What is assumed / left out:**
  - SQLite `BEGIN IMMEDIATE` transactions are assumed atomic and serializable.
  - The stop check and transition to submitting share one SQLite transaction. Workflow planning, quota evidence, model selection and checkpoint content are tested separately. Each provider invocation enters through the modeled turn guards.
  - `lease.timer` heartbeat loss (`updated.changes !== 1`), caller `AbortSignal` timing, provider streaming deltas (`text_delta` / `usage` / `session`), idempotent `requestId` replay, summary refresh, multi-task ordering inside one project, and OS PID reuse after process death are outside this model.
  - Only `MaxTurns = 2` is checked exhaustively; properties across 3+ turns rely on structural symmetry of `EnsureNoUnresolvedTurn` and `RecoveredDelivery`.
