---- MODULE EndToEnd ----
\* One trade, two connectors, the Galore account, and the brokerage.
\*
\* In this repo:
\*   GaloreCheck     js/src/index.js Galore.check. Records a decision. Sends nothing.
\*   Connect         js/src/bot.js runBot, POST /v1/bot/connect status 200. One step per process.
\*   BeginSubmit     js/src/bot.js answer() calls bot.submit. It does not read rules or decision.
\*   FinishSubmit    that bot.submit call resolves. The 401 path does not cancel it.
\*   AckRevoke       js/src/bot.js /v1/bot/next status 401 throws before that response's requests.
\*   DropReply       the reply POST's .catch. It does not send again by itself.
\*
\* Not in this repo. The documented connector contract (connect.trygalore.com /v1/bot):
\*   Deliver         /v1/bot/next returns method submit. The server is supposed to have
\*                   checked the rules. A lost reply can cause it to ask again.
\*   ChangeRules     the person changes the approved rules while a send is in flight.
\*   ContractSkew    the API contract is not the one this SDK checks. runBot does not
\*                   read a contract version from the connect or next response.

EXTENDS Integers

Agents == {"a", "b"}
Phases == {"idle", "requested", "inflight"}

VARIABLES
  rules, decision, linked, phase, sent, acked, skew, replyLost, badRules, badRevoke, badSkew

vars == <<rules, decision, linked, phase, sent, acked, skew, replyLost, badRules, badRevoke, badSkew>>

Init ==
  /\ rules = "allow"
  /\ decision = "none"
  /\ linked = [ag \in Agents |-> FALSE]
  /\ phase = [ag \in Agents |-> "idle"]
  /\ sent = [ag \in Agents |-> 0]
  /\ acked = FALSE
  /\ skew = FALSE
  /\ replyLost = FALSE
  /\ badRules = FALSE
  /\ badRevoke = FALSE
  /\ badSkew = FALSE

TotalSent == sent["a"] + sent["b"]

GaloreCheck ==
  /\ decision' = IF rules = "allow" THEN "allowed" ELSE "stopped"
  /\ UNCHANGED <<rules, linked, phase, sent, acked, skew, replyLost, badRules, badRevoke, badSkew>>

ChangeRules ==
  /\ rules' = IF rules = "allow" THEN "block" ELSE "allow"
  /\ UNCHANGED <<decision, linked, phase, sent, acked, skew, replyLost, badRules, badRevoke, badSkew>>

ContractSkew ==
  /\ skew = FALSE
  /\ skew' = TRUE
  /\ UNCHANGED <<rules, decision, linked, phase, sent, acked, replyLost, badRules, badRevoke, badSkew>>

Connect(ag) ==
  /\ ~linked[ag]
  /\ linked' = [linked EXCEPT ![ag] = TRUE]
  /\ UNCHANGED <<rules, decision, phase, sent, acked, skew, replyLost, badRules, badRevoke, badSkew>>

\* The client for-loop accepts every submit request. It does not look at the rules,
\* a lost reply, or the contract version. Those are why a server might ask again.
Deliver(ag) ==
  /\ linked[ag]
  /\ phase[ag] = "idle"
  /\ sent[ag] < 2
  /\ ~acked
  /\ phase' = [phase EXCEPT ![ag] = "requested"]
  /\ UNCHANGED <<rules, decision, linked, sent, acked, skew, replyLost, badRules, badRevoke, badSkew>>

BeginSubmit(ag) ==
  /\ phase[ag] = "requested"
  /\ phase' = [phase EXCEPT ![ag] = "inflight"]
  /\ UNCHANGED <<rules, decision, linked, sent, acked, skew, replyLost, badRules, badRevoke, badSkew>>

FinishSubmit(ag) ==
  /\ phase[ag] = "inflight"
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ sent' = [sent EXCEPT ![ag] = @ + 1]
  /\ badRules' = (badRules \/ (rules # "allow"))
  /\ badRevoke' = (badRevoke \/ acked)
  /\ badSkew' = (badSkew \/ skew)
  /\ UNCHANGED <<rules, decision, linked, acked, skew, replyLost>>

DropReply ==
  /\ TotalSent >= 1
  /\ replyLost = FALSE
  /\ replyLost' = TRUE
  /\ UNCHANGED <<rules, decision, linked, phase, sent, acked, skew, badRules, badRevoke, badSkew>>

AckRevoke ==
  /\ ~acked
  /\ acked' = TRUE
  /\ phase' = [ag \in Agents |-> IF phase[ag] = "requested" THEN "idle" ELSE phase[ag]]
  /\ UNCHANGED <<rules, decision, linked, sent, skew, replyLost, badRules, badRevoke, badSkew>>

Next ==
  \/ GaloreCheck
  \/ ChangeRules
  \/ ContractSkew
  \/ DropReply
  \/ AckRevoke
  \/ \E ag \in Agents : Connect(ag) \/ Deliver(ag) \/ BeginSubmit(ag) \/ FinishSubmit(ag)

\* Skew and a lost reply are not explored together. Each bug still has a path.
Bound == ~skew \/ ~replyLost

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ rules \in {"allow", "block"}
  /\ decision \in {"none", "allowed", "stopped"}
  /\ linked \in [Agents -> BOOLEAN]
  /\ phase \in [Agents -> Phases]
  /\ sent \in [Agents -> 0..2]
  /\ acked \in BOOLEAN
  /\ skew \in BOOLEAN
  /\ replyLost \in BOOLEAN
  /\ badRules \in BOOLEAN
  /\ badRevoke \in BOOLEAN
  /\ badSkew \in BOOLEAN

\* No order reaches the brokerage unless the rules in force at that moment allowed it.
RulesInForce == ~badRules

\* A retried request never produces two brokerage orders.
OneOrder == TotalSent <= 1

\* A revoked permission is never honoured after revocation is acknowledged.
NoSendAfterAck == ~badRevoke

\* A send is not completed while the contract is already skewed.
\* A skew that arrives after a send does not latch badSkew.
NoSendOnSkew == ~badSkew

====
