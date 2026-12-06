---- MODULE TradeGate ----
\* js/src/index.js Galore.check and js/src/bot.js answer() when method is submit.
\* check records a decision and does not call a brokerage.
\* answer calls bot.submit for a submit request and does not read that decision.

EXTENDS Integers

CONSTANT MaxSubmits

VARIABLES decision, submits
vars == <<decision, submits>>

Init ==
  /\ decision = "none"
  /\ submits = 0

GaloreCheck ==
  /\ decision' \in {"allowed", "stopped", "held", "needs_person"}
  /\ UNCHANGED submits

RunBotSubmit ==
  /\ submits < MaxSubmits
  /\ submits' = submits + 1
  /\ UNCHANGED decision

Next == GaloreCheck \/ RunBotSubmit

Spec == Init /\ [][Next]_vars

SentOnlyIfAllowed == submits = 0 \/ decision = "allowed"

====
