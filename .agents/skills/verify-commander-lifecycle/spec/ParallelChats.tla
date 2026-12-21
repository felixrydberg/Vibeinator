---- MODULE ParallelChats ----
EXTENDS FiniteSets, Naturals

\* Two Commander instances contend for one execution root. Each slot represents
\* one invocation from reservation through release, including provider startup.
Clients == {"desktop", "other"}
Tasks == {"first", "second"}
Modes == {"read", "write", "exclusive"}
Calls == [client : Clients, task : Tasks, mode : Modes]

VARIABLES owner, reserved, prepared, stops, aborted
vars == <<owner, reserved, prepared, stops, aborted>>

Init ==
  /\ owner = "none"
  /\ reserved = {}
  /\ prepared = {}
  /\ stops = {}
  /\ aborted = {}

Reserve(call) ==
  /\ owner = "none" \/ owner = call.client
  /\ \A prior \in reserved :
       /\ prior.task /= call.task
       /\ "exclusive" \notin {prior.mode, call.mode}
       /\ prior.mode /= "write" \/ call.mode /= "write"
  /\ owner' = call.client
  /\ reserved' = reserved \cup {call}
  /\ UNCHANGED <<prepared, stops, aborted>>

Prepare(call) ==
  /\ call \in reserved \ prepared
  /\ prepared' = prepared \cup {call}
  /\ UNCHANGED <<owner, reserved, stops, aborted>>

RequestStop(call) ==
  /\ call \in prepared \ stops
  /\ stops' = stops \cup {call}
  /\ UNCHANGED <<owner, reserved, prepared, aborted>>

ObserveStop(call) ==
  /\ call \in prepared \ aborted
  /\ call \in stops
  /\ aborted' = aborted \cup {call}
  /\ UNCHANGED <<owner, reserved, prepared, stops>>

Release(call) ==
  /\ call \in reserved
  /\ reserved' = reserved \ {call}
  /\ owner' = IF reserved' = {} THEN "none" ELSE owner
  /\ prepared' = prepared \ {call}
  /\ stops' = stops \ {call}
  /\ aborted' = aborted \ {call}

Next ==
  \/ \E call \in Calls : Reserve(call)
  \/ \E call \in Calls : Prepare(call)
  \/ \E call \in Calls : RequestStop(call)
  \/ \E call \in Calls : ObserveStop(call)
  \/ \E call \in Calls : Release(call)

Spec == Init /\ [][Next]_vars

LeaseHeldUntilLastRelease ==
  /\ (owner = "none") <=> (reserved = {})
  /\ \A call \in reserved : call.client = owner

OneTurnPerTask == Cardinality(reserved) = Cardinality({call.task : call \in reserved})
OneWriter == Cardinality({call \in reserved : call.mode = "write"}) <= 1
ExclusiveRunsAlone == \A call \in reserved : call.mode = "exclusive" => Cardinality(reserved) = 1
TargetedStop == aborted \subseteq stops /\ stops \subseteq prepared /\ prepared \subseteq reserved
====
