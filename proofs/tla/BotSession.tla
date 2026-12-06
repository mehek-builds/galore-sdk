---- MODULE BotSession ----
\* js/src/bot.js runBot, from checkKey through /v1/bot/connect and /v1/bot/next.
\* access is the setupCheck writeAccess. It is fixed for one run.
\* A 401 on next throws before the requests in that response are handled.
\* A 409 on connect does not store the session in the body.
\* Each 200 next that carries a submit calls bot.submit again. Request ids are not remembered.

EXTENDS Integers

CONSTANT MaxSubmits

VARIABLES access, phase, submits, submitsAtRevoke
vars == <<access, phase, submits, submitsAtRevoke>>

Blocked == {"read_only", "not_accepted"}
Open == {"trading", "signed_in", "unknown"}

Init ==
  /\ access \in (Blocked \union Open)
  /\ phase = "start"
  /\ submits = 0
  /\ submitsAtRevoke = -1

StopForAccess ==
  /\ phase = "start"
  /\ access \in Blocked
  /\ phase' = "stopped"
  /\ UNCHANGED <<access, submits, submitsAtRevoke>>

ConnectOk ==
  /\ phase \in {"start", "waiting"}
  /\ access \in Open
  /\ phase' = "linked"
  /\ UNCHANGED <<access, submits, submitsAtRevoke>>

ConnectUnauthorized ==
  /\ phase \in {"start", "waiting"}
  /\ access \in Open
  /\ phase' = "revoked"
  /\ submitsAtRevoke' = submits
  /\ UNCHANGED <<access, submits>>

ConnectConflict ==
  /\ phase \in {"start", "waiting"}
  /\ access \in Open
  /\ phase' = "waiting"
  /\ UNCHANGED <<access, submits, submitsAtRevoke>>

PollSubmit ==
  /\ phase = "linked"
  /\ submits < MaxSubmits
  /\ submits' = submits + 1
  /\ UNCHANGED <<access, phase, submitsAtRevoke>>

PollRevoked ==
  /\ phase = "linked"
  /\ phase' = "revoked"
  /\ submitsAtRevoke' = submits
  /\ UNCHANGED <<access, submits>>

Done ==
  /\ phase \in {"stopped", "revoked"}
  /\ UNCHANGED vars

Next ==
  \/ StopForAccess
  \/ ConnectOk
  \/ ConnectUnauthorized
  \/ ConnectConflict
  \/ PollSubmit
  \/ PollRevoked
  \/ Done

Spec == Init /\ [][Next]_vars

ReadOnlyNeverSubmits == access \in Blocked => submits = 0
WaitingNeverSubmits == phase = "waiting" => submits = 0
NoSubmitAfterRevoke == phase /= "revoked" \/ submits = submitsAtRevoke
AtMostOneSubmit == submits <= 1

====
