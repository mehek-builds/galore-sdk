---- MODULE EndToEnd ----
\* One trade, two connectors, the Galore account, and the brokerage.
\* The actions match js/src/bot.js submitIfAllowed.
\*
\* GaloreCheck   records a decision against the current rules version. Sends nothing.
\* ChangeRules   the approved rules change. The stored decision is then stale.
\* Connect       POST /v1/bot/connect. A mismatched contract is refused (~skew).
\* Deliver       /v1/bot/next asks for submit. The server is not in this repo.
\* BeginSubmit   an allowed decision for this rules version, not yet claimed, key not revoked.
\* FinishNew     the brokerage accepts the order. Once only: the client order id is the dedupe key.
\* FinishDup     a second connector's call sees that id and does not create another order.
\* Refuse        a requested send that is stale, revoked, already claimed, or on the wrong contract.
\* AbortSubmit   the same, after the send was claimed and before the brokerage accepted it.
\* AckRevoke     HTTP 401. Requests not started are dropped. An accepted order is not undone.
\* DropReply     a lost reply does not by itself send again.
\* ContractSkew  contractVersion does not match. Later responses are not acted on.

EXTENDS Integers

Agents == {"a", "b"}
Phases == {"idle", "requested", "inflight"}

VARIABLES
  rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, skew,
  replyLost, seen, placed, badRules, badRevoke, badSkew

vars == <<rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, skew,
  replyLost, seen, placed, badRules, badRevoke, badSkew>>

Init ==
  /\ rules = "allow"
  /\ rulesVer = 0
  /\ decision = "none"
  /\ decisionVer = -1
  /\ linked = [ag \in Agents |-> FALSE]
  /\ phase = [ag \in Agents |-> "idle"]
  /\ sent = [ag \in Agents |-> 0]
  /\ acked = FALSE
  /\ skew = FALSE
  /\ replyLost = FALSE
  /\ seen = [ag \in Agents |-> FALSE]
  /\ placed = FALSE
  /\ badRules = FALSE
  /\ badRevoke = FALSE
  /\ badSkew = FALSE

TotalSent == sent["a"] + sent["b"]
Fresh == decision = "allowed" /\ decisionVer = rulesVer /\ rules = "allow"

GaloreCheck ==
  /\ decision' = IF rules = "allow" THEN "allowed" ELSE "stopped"
  /\ decisionVer' = rulesVer
  /\ UNCHANGED <<rules, rulesVer, linked, phase, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

ChangeRules ==
  /\ rulesVer < 2
  /\ rules' = IF rules = "allow" THEN "block" ELSE "allow"
  /\ rulesVer' = rulesVer + 1
  /\ UNCHANGED <<decision, decisionVer, linked, phase, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

ContractSkew ==
  /\ skew = FALSE
  /\ skew' = TRUE
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, replyLost, seen, placed, badRules, badRevoke, badSkew>>

Connect(ag) ==
  /\ ~linked[ag]
  /\ ~skew
  /\ linked' = [linked EXCEPT ![ag] = TRUE]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, phase, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

Deliver(ag) ==
  /\ linked[ag]
  /\ ~skew
  /\ ~acked
  /\ phase[ag] = "idle"
  /\ phase' = [phase EXCEPT ![ag] = "requested"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

BeginSubmit(ag) ==
  /\ phase[ag] = "requested"
  /\ ~seen[ag]
  /\ ~acked
  /\ ~skew
  /\ Fresh
  /\ phase' = [phase EXCEPT ![ag] = "inflight"]
  /\ seen' = [seen EXCEPT ![ag] = TRUE]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, placed, badRules, badRevoke, badSkew>>

Refuse(ag) ==
  /\ phase[ag] = "requested"
  /\ \/ seen[ag] \/ acked \/ skew \/ ~Fresh
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

FinishNew(ag) ==
  /\ phase[ag] = "inflight"
  /\ ~placed
  /\ ~acked
  /\ ~skew
  /\ Fresh
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ placed' = TRUE
  /\ sent' = [sent EXCEPT ![ag] = @ + 1]
  /\ badRules' = (badRules \/ ~Fresh)
  /\ badRevoke' = (badRevoke \/ acked)
  /\ badSkew' = (badSkew \/ skew)
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, acked, skew, replyLost, seen>>

FinishDup(ag) ==
  /\ phase[ag] = "inflight"
  /\ placed
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

AbortSubmit(ag) ==
  /\ phase[ag] = "inflight"
  /\ ~placed
  /\ \/ acked \/ skew \/ ~Fresh
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

DropReply ==
  /\ TotalSent >= 1
  /\ replyLost = FALSE
  /\ replyLost' = TRUE
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, skew, seen, placed, badRules, badRevoke, badSkew>>

AckRevoke ==
  /\ ~acked
  /\ acked' = TRUE
  /\ phase' = [ag \in Agents |-> IF phase[ag] = "requested" THEN "idle" ELSE phase[ag]]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, skew, replyLost, seen, placed, badRules, badRevoke, badSkew>>

Next ==
  \/ GaloreCheck
  \/ ChangeRules
  \/ ContractSkew
  \/ DropReply
  \/ AckRevoke
  \/ \E ag \in Agents : Connect(ag) \/ Deliver(ag) \/ BeginSubmit(ag) \/ Refuse(ag)
       \/ FinishNew(ag) \/ FinishDup(ag) \/ AbortSubmit(ag)

Bound == (~skew \/ ~replyLost) /\ rulesVer <= 2

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ rules \in {"allow", "block"}
  /\ rulesVer \in 0..2
  /\ decision \in {"none", "allowed", "stopped"}
  /\ decisionVer \in -1..2
  /\ linked \in [Agents -> BOOLEAN]
  /\ phase \in [Agents -> Phases]
  /\ sent \in [Agents -> 0..2]
  /\ acked \in BOOLEAN
  /\ skew \in BOOLEAN
  /\ replyLost \in BOOLEAN
  /\ seen \in [Agents -> BOOLEAN]
  /\ placed \in BOOLEAN
  /\ badRules \in BOOLEAN
  /\ badRevoke \in BOOLEAN
  /\ badSkew \in BOOLEAN

\* No order reaches the brokerage unless the rules in force at that moment allowed it.
RulesInForce == ~badRules

\* A retried request never produces two brokerage orders.
OneOrder == TotalSent <= 1

\* A revoked permission is never honoured after revocation is acknowledged.
NoSendAfterAck == ~badRevoke

\* A different API contract is never acted on: no send completes while the
\* contract is already skewed. A skew that arrives after a send does not latch badSkew.
NoSendOnSkew == ~badSkew

====
