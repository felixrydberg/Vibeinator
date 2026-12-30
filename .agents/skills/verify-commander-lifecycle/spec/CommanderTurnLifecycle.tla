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

  \* SQLite approvals rows, at most one per turn here — crates/commander-core/src/dispatcher/approvals.rs
  approval,        \* [1..MaxTurns -> {"none", "pending", "allowed", "declined", "expired"}]
  approvalBy,      \* [1..MaxTurns -> {"none", "user", "rule", "stop", "commander"}] (rule = thread rule or skill folder)
  approvalReply,   \* Ghost history: the decision written to the provider, {"none", "allowed", "declined"}

  \* Per-client in-memory execution state — apps/commander/src/dispatcher.ts:114-124, withRootOwner (1291), startTurn (1418)
  \* Single-task projection of one reservation under withRootOwner: idle -> leased -> ... -> releasing -> idle
  pc,              \* [Clients -> {"idle", "leased", "prepared", "submitting", "provider_running", "releasing"}]
  clientTurn       \* [Clients -> 0..MaxTurns] (slot.currentTurnId)

vars == <<
  ownerPid, stopRequested, procState,
  turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched,
  reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent,
  approval, approvalBy, approvalReply,
  pc, clientTurn
>>
approvalVars == <<approval, approvalBy, approvalReply>>

TurnIds == 1..MaxTurns
Deliveries == {"none", "not-started", "submitting", "delivered", "uncertain", "not-delivered"}
Outcomes == {"none", "completed", "failed", "cancelled", "uncertain"}
Kinds == {"none", "start", "continue"}
Resolutions == {"none", "not-delivered", "delivered", "resolved"}
Approvals == {"none", "pending", "allowed", "declined", "expired"}
Deciders == {"none", "user", "rule", "stop", "commander"}
Pcs == {"idle", "leased", "prepared", "submitting", "provider_running", "releasing"}

\* packages/shared/src/commanderProcessTree.ts:20-31 & apps/commander/src/dispatcher.ts:isDeadOwner (339)
\* Only "dead" (ESRCH) is treated as dead; "unknown" (e.g. EPERM) is NOT treated as dead.
IsDeadOwner(pid) ==
  pid /= "none" /\ procState[pid] = "dead"

\* apps/commander/src/dispatcher.ts:isUnresolved (491)
IsUnresolved(t) ==
  /\ t \in 1..turnCount
  /\ \/ turnOutcome[t] = "uncertain"
     \/ turnDelivery[t] = "uncertain"
     \/ (turnOutcome[t] = "none" /\ turnDelivery[t] /= "not-started")

\* apps/commander/src/dispatcher.ts:ensureNoUnresolvedTurn (499)
EnsureNoUnresolvedTurn(kind) ==
  \A t \in 1..turnCount :
    IsUnresolved(t) =>
      /\ reconciled[t] /= "none"
      /\ ((kind = "start" /\ turnOutcome[t] = "none") =>
            \E later \in (t+1)..turnCount : turnOutcome[later] = "completed")

\* apps/commander/src/dispatcher.ts:recoverAbandonedRoot (1075)
\* Recovery is per execution root and skips reconciled turns.
RecoveredDelivery(t) ==
  IF t \in 1..turnCount /\ turnOutcome[t] = "none" /\ reconciled[t] = "none" THEN
    IF turnDelivery[t] = "not-started" THEN "not-delivered" ELSE "uncertain"
  ELSE turnDelivery[t]

RecoveredOutcome(t) ==
  IF t \in 1..turnCount /\ turnOutcome[t] = "none" /\ reconciled[t] = "none" THEN
    IF turnDelivery[t] = "not-started" THEN "cancelled" ELSE "uncertain"
  ELSE turnOutcome[t]

\* approvals.rs:close. Closes every request still pending in the turns \in ts; answered ones keep their decision.
CloseApprovals(ts, state, by) ==
  /\ approval' = [t \in TurnIds |-> IF t \in ts /\ approval[t] = "pending" THEN state ELSE approval[t]]
  /\ approvalBy' = [t \in TurnIds |-> IF t \in ts /\ approval[t] = "pending" THEN by ELSE approvalBy[t]]
  /\ UNCHANGED approvalReply

\* apps/commander/src/dispatcher.ts:requestStopForTurn (active-turn lookup within the target task)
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
  /\ approval = [t \in TurnIds |-> "none"]
  /\ approvalBy = [t \in TurnIds |-> "none"]
  /\ approvalReply = [t \in TurnIds |-> "none"]
  /\ pc = [c \in Clients |-> "idle"]
  /\ clientTurn = [c \in Clients |-> 0]

\* apps/commander/src/dispatcher.ts:recoverDeadOwnersOnOpen (1128)
RecoverDeadOwnerOnOpen(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "idle"
  /\ IsDeadOwner(ownerPid)
  /\ turnDelivery' = [t \in TurnIds |-> RecoveredDelivery(t)]
  /\ turnOutcome' = [t \in TurnIds |-> RecoveredOutcome(t)]
  /\ ownerPid' = "none"
  /\ stopRequested' = FALSE
  /\ CloseApprovals(TurnIds, "expired", "commander")
  /\ UNCHANGED <<procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, pc, clientTurn>>

\* apps/commander/src/dispatcher.ts:acquireRootOwner (1161)
AcquireLease(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "idle"
  /\ (ownerPid = "none" \/ IsDeadOwner(ownerPid))
  /\ IF IsDeadOwner(ownerPid) THEN
       /\ turnDelivery' = [t \in TurnIds |-> RecoveredDelivery(t)]
       /\ turnOutcome' = [t \in TurnIds |-> RecoveredOutcome(t)]
       /\ CloseApprovals(TurnIds, "expired", "commander")
     ELSE
       UNCHANGED <<turnDelivery, turnOutcome, approvalVars>>
  /\ ownerPid' = c
  /\ stopRequested' = FALSE
  /\ pc' = [pc EXCEPT ![c] = "leased"]
  /\ UNCHANGED <<procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn>>

\* apps/commander/src/dispatcher.ts:releaseRootOwner (1276)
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
  /\ UNCHANGED <<procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, approvalVars>>

\* apps/commander/src/dispatcher.ts:startTurn (1418) and insertTurnStart (714)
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
  /\ UNCHANGED <<ownerPid, stopRequested, procState, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, approvalVars>>

\* apps/commander/src/dispatcher.ts:startTurn stop-before-submission path (1564) and terminal commit (1662)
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
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, approvalVars>>

\* apps/commander/src/dispatcher.ts:startTurn transition not-started -> submitting (1564)
BeginSubmitting(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "prepared"
  /\ LET t == clientTurn[c] IN
       /\ stopEvent[t] = FALSE
       /\ turnDelivery[t] = "not-started"
       /\ turnDelivery' = [turnDelivery EXCEPT ![t] = "submitting"]
  /\ pc' = [pc EXCEPT ![c] = "submitting"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn, approvalVars>>

\* apps/commander/src/dispatcher.ts:startTurn providerApi.runProvider invocation (1598)
DispatchProvider(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "submitting"
  /\ LET t == clientTurn[c] IN
       turnDispatched' = [turnDispatched EXCEPT ![t] = TRUE]
  /\ pc' = [pc EXCEPT ![c] = "provider_running"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnDelivery, turnOutcome, turnKind, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn, approvalVars>>

\* apps/commander/src/dispatcher.ts:startTurn terminal evidence classification + final SQLite commit (1636)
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
  /\ CloseApprovals({clientTurn[c]}, "expired", "commander")
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted>>

\* approvals.rs:Broker::request. The stop check and the insert share one transaction, so a request that
\* arrives after Stop is already declined. Rules allow, read-only and hidden runs decline, the rest wait.
AskApproval(c, state) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "provider_running"
  /\ LET t == clientTurn[c] IN
       /\ approval[t] = "none"
       /\ (stopEvent[t] => state = "stopped")
       /\ (state = "stopped" => stopEvent[t])
       /\ approval' = [approval EXCEPT ![t] =
            CASE state = "wait" -> "pending"
              [] state = "rule" -> "allowed"
              [] OTHER -> "declined"]
       /\ approvalBy' = [approvalBy EXCEPT ![t] =
            CASE state = "wait" -> "none"
              [] state = "rule" -> "rule"
              [] state = "stopped" -> "stop"
              [] OTHER -> "commander"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, approvalReply, pc, clientTurn>>

\* approvals.rs:answer_approval (any client, no lease required). A dead owner is recovered first, which
\* closes the request, so an answer only commits while the owner is not known to be dead.
AnswerApproval(c, t, state) ==
  /\ procState[c] /= "dead"
  /\ ~IsDeadOwner(ownerPid)
  /\ approval[t] = "pending"
  /\ approval' = [approval EXCEPT ![t] = state]
  /\ approvalBy' = [approvalBy EXCEPT ![t] = "user"]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, approvalReply, pc, clientTurn>>

\* providers/mod.rs:converse. The owner reads the stored decision and writes it to the provider once.
\* After Stop the provider hears nothing; its process tree is terminated instead.
ReplyToProvider(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] = "provider_running"
  /\ LET t == clientTurn[c] IN
       /\ approval[t] \in {"allowed", "declined"}
       /\ approvalBy[t] /= "stop"
       /\ approvalReply[t] = "none"
       /\ approvalReply' = [approvalReply EXCEPT ![t] = approval[t]]
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, approval, approvalBy, pc, clientTurn>>

\* apps/commander/src/dispatcher.ts:requestStopForTurn (992; cross-client, no owner lease required)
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
  /\ CloseApprovals({t}, "declined", "stop")
  /\ UNCHANGED <<ownerPid, procState, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, finishedEvent, pc, clientTurn>>

\* apps/commander/src/dispatcher.ts:reconcileTurn (1895)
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
  /\ UNCHANGED <<ownerPid, stopRequested, procState, turnCount, turnKind, turnDispatched, stopEvent, stoppedWhileNotStarted, finishedEvent, clientTurn, approvalVars>>

\* Process becomes unreadable to inspectProcess (e.g. EPERM) while still running
BecomeUnreadable(c) ==
  /\ procState[c] = "alive"
  /\ pc[c] /= "idle"
  /\ procState' = [procState EXCEPT ![c] = "unknown"]
  /\ UNCHANGED <<ownerPid, stopRequested, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, pc, clientTurn, approvalVars>>

\* Sudden crash / SIGKILL while holding an execution root lease
CrashClient(c) ==
  /\ procState[c] /= "dead"
  /\ pc[c] /= "idle"
  /\ procState' = [procState EXCEPT ![c] = "dead"]
  /\ UNCHANGED <<ownerPid, stopRequested, turnCount, turnDelivery, turnOutcome, turnKind, turnDispatched, reconciled, stopEvent, stoppedWhileNotStarted, finishedEvent, pc, clientTurn, approvalVars>>

\* Terminal stuttering when every modeled client has crashed (keeps TLC's deadlock check focused on live clients)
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
  \/ \E c \in Clients, state \in {"wait", "rule", "refuse", "stopped"} : AskApproval(c, state)
  \/ \E c \in Clients, t \in TurnIds, state \in {"allowed", "declined"} : AnswerApproval(c, t, state)
  \/ \E c \in Clients : ReplyToProvider(c)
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
  /\ approval \in [TurnIds -> Approvals]
  /\ approvalBy \in [TurnIds -> Deciders]
  /\ approvalReply \in [TurnIds -> {"none", "allowed", "declined"}]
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

\* Promise 8: A provider is allowed to act only after a stored allow from the user or a rule.
AllowNeedsStoredDecision ==
  \A t \in TurnIds :
    /\ approval[t] = "allowed" => approvalBy[t] \in {"user", "rule"}
    /\ approvalReply[t] /= "none" => approvalReply[t] = approval[t]

\* Promise 9: A request waits only inside its running turn. Stop, recovery and the turn's end all close it.
PendingOnlyWhileRunning ==
  \A t \in TurnIds :
    approval[t] = "pending" =>
      /\ ~stopEvent[t]
      /\ turnOutcome[t] = "none"
      /\ \E c \in Clients : pc[c] = "provider_running" /\ clientTurn[c] = t

\* Promise 10: The first decision stands. No later answer, Stop, recovery or restart changes it.
ClosedApprovalsNeverChange ==
  [][\A t \in TurnIds :
       approval[t] \notin {"none", "pending"} =>
         approval'[t] = approval[t] /\ approvalBy'[t] = approvalBy[t]]_vars

====
