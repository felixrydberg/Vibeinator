---- MODULE CommanderTurnLifecycle ----
EXTENDS Naturals, FiniteSets

CONSTANTS
  Clients,   \* Set of Commander client processes, e.g. {"c1", "c2"}
  MaxTurns   \* Maximum turns in the single modeled task, e.g. 2

ASSUME MaxTurns \in Nat /\ MaxTurns >= 2
ASSUME Cardinality(Clients) >= 2

VARIABLES
  \* SQLite lease for a single execution root — apps/commander/src/storage/store.ts:370-382
  ownerPid,        \* owner_leases.owner_pid \in Clients \cup {"none"}
  stopRequested,   \* owner_leases.stop_requested_at IS NOT NULL

  \* OS process visibility — packages/shared/src/commanderProcessTree.ts:20-31
  procState,       \* [Clients -> {"alive", "unknown", "dead"}]

  \* SQLite turns rows (1..MaxTurns) — apps/commander/src/storage/store.ts:95-114
  turnCount,       \* Number of created turns in 0..MaxTurns
  turnDelivery,    \* [1..MaxTurns -> {"none", "not-started", "submitting", "delivered", "uncertain", "not-delivered"}]
  turnOutcome,     \* [1..MaxTurns -> {"none", "completed", "failed", "cancelled", "uncertain"}]
  turnKind,        \* [1..MaxTurns -> {"none", "start", "continue"}]
  turnDispatched,  \* Ghost history: whether providerApi.runProvider was invoked for turn t

  \* SQLite reconciliation rows — apps/commander/src/storage/store.ts:157-165
  reconciled,      \* [1..MaxTurns -> {"none", "not-delivered", "delivered", "resolved"}]

  \* SQLite events durability flags — apps/commander/src/storage/store.ts:134-155
  stopEvent,              \* [1..MaxTurns -> BOOLEAN] (turn.stop-requested)
  stoppedWhileNotStarted, \* Ghost history: turn.stop-requested committed while turn was still "not-started"
  finishedEvent,          \* [1..MaxTurns -> BOOLEAN] (turn.finished)

  \* Per-client in-memory execution state — apps/commander/src/dispatcher.ts:114-124, 1228-1242, 1355-1710
  \* One top-level command per withRootOwner lease: idle -> leased -> ... -> releasing -> idle
  pc,              \* [Clients -> {"idle", "leased", "prepared", "submitting", "provider_running", "releasing"}]
  clientTurn       \* [Clients -> 0..MaxTurns] (lease.currentTurnId)

vars == <<
  ownerPid, stopRequested, procState,
  turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched,
  reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent,
  pc, clientTurn
>>

TurnIds == 1..MaxTurns
Deliveries == {"none", "not-started", "submitting", "delivered", "uncertain", "not-delivered"}
Outcomes == {"none", "completed", "failed", "cancelled", "uncertain"}
Kinds == {"none", "start", "continue"}
Resolutions == {"none", "not-delivered", "delivered", "resolved"}
Pcs == {"idle", "leased", "prepared", "submitting", "provider_running", "releasing"}

\* packages/shared/src/commanderProcessTree.ts:20-31 & apps/commander/src/dispatcher.ts:332-335
\* Only "dead" (ESRCH) is treated as dead; "unknown" (e.g. EPERM) is NOT treated as dead.
IsDeadOwner(pid) ==
  pid /= "none" /\ procState[pid] = "dead"

\* apps/commander/src/dispatcher.ts:484-490
IsUnresolved(t) ==
  /\ t \in 1..turnCount
  /\ \/ turnOutcome[t] = "uncertain"
     \/ turnDelivery[t] = "uncertain"
     \/ (turnOutcome[t] = "none" /\ turnDelivery[t] /= "not-started")

\* apps/commander/src/dispatcher.ts:492-531
EnsureNoUnresolvedTurn(kind) ==
  \A t \in 1..turnCount :
    IsUnresolved(t) =>
      /\ reconciled[t] /= "none"
      /\ ((kind = "start" /\ turnOutcome[t] = "none") =>
            \E later \in (t+1)..turnCount : turnOutcome[later] = "completed")

\* apps/commander/src/dispatcher.ts:1012-1063 (recoverAbandonedRoot)
\* Recovery is per execution root and skips reconciled turns.
RecoveredDelivery(t) ==
  IF t \in 1..turnCount /\ turnOutcome[t] = "none" /\ reconciled[t] = "none" THEN
    IF turnDelivery[t] = "not-started" THEN "not-delivered" ELSE "uncertain"
  ELSE turnDelivery[t]

RecoveredOutcome(t) ==
  IF t \in 1..turnCount /\ turnOutcome[t] = "none" /\ reconciled[t] = "none" THEN
    IF turnDelivery[t] = "not-started" THEN "cancelled" ELSE "uncertain"
  ELSE turnOutcome[t]

\* apps/commander/src/dispatcher.ts:929-1010 (active turn lookup in requestStopForTurn)
IsStoppableActiveTurn(t) ==
  /\ t \in 1..turnCount
  /\ turnOutcome[t] = "none"
  /\ turnDelivery[t] \in {"not-started", "submitting", "delivered"}
  /\ ~finishedEvent[t]
  /\ reconciled[t] = "none"

IsLatestStoppableActiveTurn(t) ==
  /\ IsStoppableActiveTurn(t)
  /\ \A other \in 1..turnCount : IsStoppableActiveTurn(other) => other <= t

Init ==
  /\ ownerPid = "none"
  /\ stopRequested = FALSE
  /\ procState = [c \in Clients |-> "alive"]
  /\ turnCount = 0
  /\ turnDelivery = [t \in TurnIds |-> "none"]
  /\ turnOutcome = [t \in TurnIds |-> "none"]
  /\ turnKind = [t \in TurnIds |-> "none"]
  /\ turnDispatched = [t \in TurnIds |-> FALSE]
  /\ reconciled = [t \in TurnIds |-> "none"]
  /\ stopEvent = [t \in TurnIds |-> FALSE]
  /\ stoppedWhileNotStarted = [t \in TurnIds |-> FALSE]
  /\ finishedEvent = [t \in TurnIds |-> FALSE]
  /\ pc = [c \in Clients |-> "idle"]
  /\ clientTurn = [c \in Clients |-> 0]

\* apps/commander/src/dispatcher.ts:1065-1096 (recoverDeadOwnersOnOpen)
RecoverDeadOwnerOnOpen(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "idle"
  /\ IsDeadOwner(ownerPid)
  /\ turnDelivery' = [t \in TurnIds |-> RecoveredDelivery(t)]
  /\ turnOutcome' = [t \in TurnIds |-> RecoveredOutcome(t)]
  /\ ownerPid' = "none"
  /\ stopRequested' = FALSE
  /\ UNCHANGED <<procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, pc, clientTurn>>

\* apps/commander/src/dispatcher.ts:1098-1211 (acquireRootOwner inside withRootOwner)
AcquireLease(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "idle"
  /\ (ownerPid = "none" \/ IsDeadOwner(ownerPid))
  /\ IF IsDeadOwner(ownerPid) THEN
       /\ turnDelivery' = [t \in TurnIds |-> RecoveredDelivery(t)]
       /\ turnOutcome' = [t \in TurnIds |-> RecoveredOutcome(t)]
     ELSE
       UNCHANGED <<turnDelivery, turnOutcome>>
  /\ ownerPid' = c
  /\ stopRequested' = FALSE
  /\ pc' = [pc EXCEPT ![c] = "leased"]
  /\ UNCHANGED <<procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn>>

\* apps/commander/src/dispatcher.ts:1213-1226 (releaseRootOwner in withRootOwner finally)
\* Can run either after a command commits ("releasing") or after a rejected/non-turn project command ("leased").
ReleaseLease(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] \in {"leased", "releasing"}
  /\ IF ownerPid = c THEN
       /\ ownerPid' = "none"
       /\ stopRequested' = FALSE
     ELSE
       UNCHANGED <<ownerPid, stopRequested>>
  /\ pc' = [pc EXCEPT ![c] = "idle"]
  /\ clientTurn' = [clientTurn EXCEPT ![c] = 0]
  /\ UNCHANGED <<procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent>>

\* apps/commander/src/dispatcher.ts:1355-1486 & 707-795 (startTurn validation + insertTurnStart)
PrepareTurn(c, kind) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "leased"
  /\ kind \in {"start", "continue"}
  /\ turnCount < MaxTurns
  /\ (kind = "continue" => turnCount > 0)
  /\ EnsureNoUnresolvedTurn(kind)
  /\ LET newT == turnCount + 1 IN
       /\ turnCount' = newT
       /\ turnDelivery' = [turnDelivery EXCEPT ![newT] = "not-started"]
       /\ turnOutcome' = [turnOutcome EXCEPT ![newT] = "none"]
       /\ turnKind' = [turnKind EXCEPT ![newT] = kind]
       /\ turnDispatched' = [turnDispatched EXCEPT ![newT] = FALSE]
       /\ pc' = [pc EXCEPT ![c] = "prepared"]
       /\ clientTurn' = [clientTurn EXCEPT ![c] = newT]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent>>

\* apps/commander/src/dispatcher.ts:1490-1533 & 1579-1688 (stopBeforeSubmission path)
StopBeforeSubmit(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "prepared"
  /\ LET t == clientTurn[c] IN
       /\ stopEvent[t] = TRUE
       /\ turnDelivery' = [turnDelivery EXCEPT ![t] = "not-delivered"]
       /\ turnOutcome' = [turnOutcome EXCEPT ![t] = "cancelled"]
       /\ finishedEvent' = [finishedEvent EXCEPT ![t] = TRUE]
  /\ pc' = [pc EXCEPT ![c] = "releasing"]
  /\ clientTurn' = [clientTurn EXCEPT ![c] = 0]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted>>

\* apps/commander/src/dispatcher.ts:1497-1519 (transition not-started -> submitting)
BeginSubmitting(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "prepared"
  /\ LET t == clientTurn[c] IN
       /\ stopEvent[t] = FALSE
       /\ turnDelivery[t] = "not-started"
       /\ turnDelivery' = [turnDelivery EXCEPT ![t] = "submitting"]
  /\ pc' = [pc EXCEPT ![c] = "submitting"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn>>

\* apps/commander/src/dispatcher.ts:1530-1558 (providerApi.runProvider invocation)
DispatchProvider(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "submitting"
  /\ LET t == clientTurn[c] IN
       turnDispatched' = [turnDispatched EXCEPT ![t] = TRUE]
  /\ pc' = [pc EXCEPT ![c] = "provider_running"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnDelivery, turnOutcome, turnKind, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn>>

\* apps/commander/src/dispatcher.ts:1579-1688 (terminal evidence classification + final SQLite commit)
FinishProvider(c, resultMode) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "provider_running"
  /\ resultMode \in {"completed", "spawn_error", "uncertain"}
  /\ LET t == clientTurn[c]
         newDelivery ==
           IF resultMode = "completed" THEN "delivered"
           ELSE IF resultMode = "spawn_error" THEN "not-delivered"
           ELSE "uncertain"
         newOutcome ==
           IF resultMode = "completed" THEN "completed"
           ELSE IF resultMode = "spawn_error" THEN "failed"
           ELSE "uncertain"
     IN
       /\ turnDelivery' = [turnDelivery EXCEPT ![t] = newDelivery]
       /\ turnOutcome' = [turnOutcome EXCEPT ![t] = newOutcome]
       /\ finishedEvent' = [finishedEvent EXCEPT ![t] = TRUE]
  /\ pc' = [pc EXCEPT ![c] = "releasing"]
  /\ clientTurn' = [clientTurn EXCEPT ![c] = 0]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted>>

\* apps/commander/src/dispatcher.ts:929-1010 (requestStopForTurn — cross-client, no owner lease required)
RequestStop(c, t) ==
  /\ procState[c] /= "dead"
  /\ ownerPid /= "none"
  /\ IsLatestStoppableActiveTurn(t)
  /\ ~stopEvent[t]
  /\ stopRequested' = TRUE
  /\ stopEvent' = [stopEvent EXCEPT ![t] = TRUE]
  /\ stoppedWhileNotStarted' =
       IF turnDelivery[t] = "not-started" THEN
         [stoppedWhileNotStarted EXCEPT ![t] = TRUE]
       ELSE stoppedWhileNotStarted
  /\ UNCHANGED <<ownerPid, procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, finishedEvent, pc, clientTurn>>

\* apps/commander/src/dispatcher.ts:1823-1897 (reconcileTurn inside withRootOwner)
ReconcileTurn(c, t, res) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "leased"
  /\ t \in 1..turnCount
  /\ reconciled[t] = "none"
  /\ IsUnresolved(t)
  /\ res \in {"not-delivered", "delivered", "resolved"}
  /\ LET newDelivery == IF res = "not-delivered" THEN "not-delivered" ELSE "delivered"
         newOutcome ==
           IF res = "not-delivered" THEN "cancelled"
           ELSE IF res = "delivered" THEN "none"
           ELSE "completed"
     IN
       /\ turnDelivery' = [turnDelivery EXCEPT ![t] = newDelivery]
       /\ turnOutcome' = [turnOutcome EXCEPT ![t] = newOutcome]
       /\ reconciled' = [reconciled EXCEPT ![t] = res]
  /\ pc' = [pc EXCEPT ![c] = "releasing"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnKind, turnDispatched, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn>>

\* Process becomes unreadable to inspectProcess (e.g. EPERM) while still running
BecomeUnreadable(c) ==
  /\ procState[c] = "alive"
  /\ pc[c] /= "idle"
  /\ procState' = [procState EXCEPT ![c] = "unknown"]
  /\ UNCHANGED <<ownerPid, stopRequested, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, pc, clientTurn>>

\* Sudden crash / SIGKILL while holding an execution root lease
CrashClient(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] /= "idle"
  /\ procState' = [procState EXCEPT ![c] = "dead"]
  /\ UNCHANGED <<ownerPid, stopRequested, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, pc, clientTurn>>

\* Terminal stuttering when every modeled client has crashed (keeps NoDeadlock meaningful)
AllClientsCrashed ==
  /\ \A c \in Clients : procState[c] = "dead"
  /\ UNCHANGED vars

Next ==
  \/ \E c \in Clients : RecoverDeadOwnerOnOpen(c)
  \/ \E c \in Clients : AcquireLease(c)
  \/ \E c \in Clients : ReleaseLease(c)
  \/ \E c \in Clients, kind \in {"start", "continue"} : PrepareTurn(c, kind)
  \/ \E c \in Clients : StopBeforeSubmit(c)
  \/ \E c \in Clients : BeginSubmitting(c)
  \/ \E c \in Clients : DispatchProvider(c)
  \/ \E c \in Clients, m \in {"completed", "spawn_error", "uncertain"} : FinishProvider(c, m)
  \/ \E c \in Clients, t \in TurnIds : RequestStop(c, t)
  \/ \E c \in Clients, t \in TurnIds, res \in {"not-delivered", "delivered", "resolved"} : ReconcileTurn(c, t, res)
  \/ \E c \in Clients : BecomeUnreadable(c)
  \/ \E c \in Clients : CrashClient(c)
  \/ AllClientsCrashed

Spec == Init /\ [][Next]_vars

\* -------------------- Safety Invariants --------------------

TypeOK ==
  /\ ownerPid \in Clients \cup {"none"}
  /\ stopRequested \in BOOLEAN
  /\ procState \in [Clients -> {"alive", "unknown", "dead"}]
  /\ turnCount \in 0..MaxTurns
  /\ turnDelivery \in [TurnIds -> Deliveries]
  /\ turnOutcome \in [TurnIds -> Outcomes]
  /\ turnKind \in [TurnIds -> Kinds]
  /\ turnDispatched \in [TurnIds -> BOOLEAN]
  /\ reconciled \in [TurnIds -> Resolutions]
  /\ stopEvent \in [TurnIds -> BOOLEAN]
  /\ stoppedWhileNotStarted \in [TurnIds -> BOOLEAN]
  /\ finishedEvent \in [TurnIds -> BOOLEAN]
  /\ pc \in [Clients -> Pcs]
  /\ clientTurn \in [Clients -> 0..MaxTurns]

\* Promise 1: At most one live client owns or executes work on this execution root, even when PID inspection returns "unknown".
SingleOwnerMutualExclusion ==
  /\ Cardinality({c \in Clients : procState[c] /= "dead" /\ pc[c] /= "idle"}) <= 1
  /\ \A c \in Clients :
       (procState[c] /= "dead" /\ pc[c] /= "idle") => ownerPid = c

\* Promise 2: Every provider run is preceded by a durable SQLite turn row in "submitting" state.
PersistBeforeDispatch ==
  \A c \in Clients :
    (procState[c] /= "dead" /\ pc[c] = "provider_running") =>
      /\ clientTurn[c] \in 1..turnCount
      /\ turnDelivery[clientTurn[c]] = "submitting"
      /\ turnOutcome[clientTurn[c]] = "none"
      /\ turnDispatched[clientTurn[c]] = TRUE

\* Promise 3: A turn stopped before submission never invokes the provider.
StopBeforeSubmissionNeverDispatches ==
  \A t \in 1..turnCount :
    /\ stoppedWhileNotStarted[t] => ~turnDispatched[t]
    /\ (turnDelivery[t] = "not-delivered" /\ turnOutcome[t] = "cancelled" /\ reconciled[t] = "none") =>
         ~turnDispatched[t]

\* Promise 4: Uncertain delivery blocks every new turn in the task until explicit reconciliation.
NoDispatchWhileUnreconciled ==
  \A t2 \in 1..turnCount :
    \A t1 \in 1..(t2 - 1) :
      IsUnresolved(t1) => reconciled[t1] /= "none"

\* Promise 5: Once a user reconciles a turn, crash recovery never overwrites it back to uncertain or contradicts reconciliation.
ReconciledTurnMatchesDecision ==
  \A t \in 1..turnCount :
    /\ (reconciled[t] = "not-delivered") =>
         (turnDelivery[t] = "not-delivered" /\ turnOutcome[t] = "cancelled")
    /\ (reconciled[t] = "delivered") =>
         (turnDelivery[t] = "delivered" /\ turnOutcome[t] = "none")
    /\ (reconciled[t] = "resolved") =>
         (turnDelivery[t] = "delivered" /\ turnOutcome[t] = "completed")

\* Promise 6: After a turn is reconciled as "delivered", the next turn must be a Resume or Handoff, never a fresh turns.start.
NoFreshStartAfterDeliveredReconcile ==
  \A t1 \in 1..turnCount :
    (reconciled[t1] = "delivered" /\ t1 < turnCount) =>
      turnKind[t1 + 1] = "continue"

\* Promise 7: Completing a continuation turn after a "delivered" reconciliation unblocks future fresh turns.start calls.
CompletedContinuationUnblocksFreshStart ==
  ( /\ turnCount >= 2
    /\ turnDelivery[turnCount] = "delivered"
    /\ turnOutcome[turnCount] = "completed"
    /\ \A t \in 1..(turnCount - 1) : IsUnresolved(t) => reconciled[t] /= "none"
  ) => EnsureNoUnresolvedTurn("start")

====
