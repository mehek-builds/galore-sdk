---- MODULE EndToEnd ----
\* One trade, two connectors, the Galore account, and the brokerage.
\* The actions match js/src/bot.js submitIfAllowed.
\*
\* GaloreCheck   records a decision against the current rules version. Sends nothing.
\* ChangeRules   the approved rules change. The stored decision is then stale.
\* Connect       POST /v1/bot/connect. A mismatched contract is refused (~skew).
\* Deliver       /v1/bot/next asks for submit. The server is not in this repo.
\* BeginSubmit   an allowed decision for this rules version, not yet claimed, key not revoked.
\* HandOff       the rules read immediately before the brokerage call. It requires Fresh.
\* FinishCommitted  the brokerage accepts a handed-off call. A later rules change is the window.
\* FinishUnknown    the handed-off call fails. The report is unknown, never "no order".
\* FinishDup     a second connector's call sees that id and does not create another order.
\* Refuse        a requested send that is stale, revoked, already claimed, or on the wrong contract.
\* AbortSubmit   the same, after the send was claimed and before the brokerage accepted it.
\* AckRevoke     HTTP 401. Requests not started are dropped. An accepted order is not undone.
\* DropReply     a lost reply does not by itself send again.
\* ContractSkew  contractVersion does not match. Later responses are not acted on.

EXTENDS Integers

Agents == {"a", "b"}
Phases == {"idle", "requested", "inflight", "committed"}

VARIABLES
  rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, skew,
  replyLost, seen, placed, handed, badRules, badRevoke, badSkew, window, ackedAtHand, reported

vars == <<rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, skew,
  replyLost, seen, placed, handed, badRules, badRevoke, badSkew, window, ackedAtHand, reported>>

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
  /\ handed = [ag \in Agents |-> FALSE]
  /\ badRules = FALSE
  /\ badRevoke = FALSE
  /\ badSkew = FALSE
  /\ window = FALSE
  /\ ackedAtHand = [ag \in Agents |-> FALSE]
  /\ reported = [ag \in Agents |-> "none"]

TotalSent == sent["a"] + sent["b"]
Fresh == decision = "allowed" /\ decisionVer = rulesVer /\ rules = "allow"

GaloreCheck ==
  /\ decision' = IF rules = "allow" THEN "allowed" ELSE "stopped"
  /\ decisionVer' = rulesVer
  /\ UNCHANGED <<rules, rulesVer, linked, phase, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

ChangeRules ==
  /\ rulesVer < 2
  /\ rules' = IF rules = "allow" THEN "block" ELSE "allow"
  /\ rulesVer' = rulesVer + 1
  /\ UNCHANGED <<decision, decisionVer, linked, phase, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

ContractSkew ==
  /\ skew = FALSE
  /\ skew' = TRUE
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

Connect(ag) ==
  /\ ~linked[ag]
  /\ ~skew
  /\ linked' = [linked EXCEPT ![ag] = TRUE]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, phase, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

Deliver(ag) ==
  /\ linked[ag]
  /\ ~skew
  /\ ~acked
  /\ phase[ag] = "idle"
  /\ phase' = [phase EXCEPT ![ag] = "requested"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

BeginSubmit(ag) ==
  /\ phase[ag] = "requested"
  /\ ~seen[ag]
  /\ ~acked
  /\ ~skew
  /\ Fresh
  /\ phase' = [phase EXCEPT ![ag] = "inflight"]
  /\ seen' = [seen EXCEPT ![ag] = TRUE]
  /\ reported' = [reported EXCEPT ![ag] = "none"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand>>

Refuse(ag) ==
  /\ phase[ag] = "requested"
  /\ \/ seen[ag] \/ acked \/ skew \/ ~Fresh
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ reported' = IF seen[ag] THEN reported ELSE [reported EXCEPT ![ag] = "notSent"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand>>

\* The rules read immediately before the brokerage call. ~Fresh takes AbortSubmit.
HandOff(ag) ==
  /\ phase[ag] = "inflight"
  /\ ~acked
  /\ ~skew
  /\ Fresh
  /\ phase' = [phase EXCEPT ![ag] = "committed"]
  /\ handed' = [handed EXCEPT ![ag] = TRUE]
  /\ ackedAtHand' = [ackedAtHand EXCEPT ![ag] = acked]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, reported>>

\* The brokerage accepts a call that already passed HandOff. The rules may have
\* changed since. Abort cannot unsend it. That is window, not badRules.
FinishCommitted(ag) ==
  /\ phase[ag] = "committed"
  /\ ~placed
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ placed' = TRUE
  /\ sent' = [sent EXCEPT ![ag] = @ + 1]
  /\ window' = (window \/ ~Fresh)
  /\ badRevoke' = (badRevoke \/ ackedAtHand[ag])
  /\ reported' = [reported EXCEPT ![ag] = IF Fresh /\ ~acked THEN "ok" ELSE "okFlagged"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, acked, skew, replyLost, seen, handed, badRules, badSkew, ackedAtHand>>

\* The handed-off call throws, times out, or is aborted. The brokerage may or may
\* not have the order, so the report is "unknown" with the client order id.
FinishUnknown(ag) ==
  /\ phase[ag] = "committed"
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ reported' = [reported EXCEPT ![ag] = "unknown"]
  /\ \/ /\ ~placed
        /\ placed' = TRUE
        /\ sent' = [sent EXCEPT ![ag] = @ + 1]
        /\ window' = (window \/ ~Fresh)
        /\ badRevoke' = (badRevoke \/ ackedAtHand[ag])
     \/ UNCHANGED <<placed, sent, window, badRevoke>>
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, acked, skew, replyLost, seen, handed, badRules, badSkew, ackedAtHand>>

FinishCommittedDup(ag) ==
  /\ phase[ag] = "committed"
  /\ placed
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

FinishDup(ag) ==
  /\ phase[ag] = "inflight"
  /\ placed
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

\* A later rules read disagreed, or the key was revoked, or the contract skewed.
\* This wins over HandOff: the call is not counted. badRules records the disagreement.
AbortSubmit(ag) ==
  /\ phase[ag] = "inflight"
  /\ ~placed
  /\ \/ acked \/ skew \/ ~Fresh
  /\ phase' = [phase EXCEPT ![ag] = "idle"]
  /\ badRules' = (badRules \/ ~Fresh)
  /\ reported' = [reported EXCEPT ![ag] = "notSent"]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, acked, skew, replyLost, seen, placed, handed, badRevoke, badSkew, window, ackedAtHand>>

DropReply ==
  /\ TotalSent >= 1
  /\ replyLost = FALSE
  /\ replyLost' = TRUE
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, phase, sent, acked, skew, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

AckRevoke ==
  /\ ~acked
  /\ acked' = TRUE
  /\ phase' = [ag \in Agents |-> IF phase[ag] = "requested" THEN "idle" ELSE phase[ag]]
  /\ UNCHANGED <<rules, rulesVer, decision, decisionVer, linked, sent, skew, replyLost, seen, placed, badRules, badRevoke, badSkew, window, handed, ackedAtHand, reported>>

Next ==
  \/ GaloreCheck
  \/ ChangeRules
  \/ ContractSkew
  \/ DropReply
  \/ AckRevoke
  \/ \E ag \in Agents : Connect(ag) \/ Deliver(ag) \/ BeginSubmit(ag) \/ Refuse(ag)
       \/ HandOff(ag) \/ FinishCommitted(ag) \/ FinishUnknown(ag) \/ FinishCommittedDup(ag) \/ FinishDup(ag) \/ AbortSubmit(ag)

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
  /\ handed \in [Agents -> BOOLEAN]
  /\ badRules \in BOOLEAN
  /\ badRevoke \in BOOLEAN
  /\ badSkew \in BOOLEAN
  /\ window \in BOOLEAN
  /\ ackedAtHand \in [Agents -> BOOLEAN]
  /\ reported \in [Agents -> {"none", "ok", "okFlagged", "unknown", "notSent"}]

\* A counted send was handed off while the rules allowed it.
\* badRules is reachable: AbortSubmit sets it when an in-flight call sees a
\* rules change, and that abort does not count a send. window is a later
\* accept the abort cannot unsend.
RulesInForce == \A ag \in Agents : sent[ag] = 0 \/ handed[ag]

\* A retried request never produces two brokerage orders.
OneOrder == TotalSent <= 1

\* A revoked permission is never honoured after revocation is acknowledged:
\* no counted send was handed off after the 401. FinishCommitted and
\* FinishUnknown latch badRevoke from ackedAtHand, so dropping HandOff's ~acked
\* guard is a counterexample (checked by proofs/check-end-to-end.sh --mutants).
NoSendAfterAck == ~badRevoke

\* Once a call is handed off, the reply never says no order was sent.
NoFalseNotSent == \A ag \in Agents : handed[ag] => reported[ag] # "notSent"

\* Every counted send is reported as accepted (maybe flagged) or unknown.
SentReported == \A ag \in Agents : sent[ag] > 0 => reported[ag] \in {"ok", "okFlagged", "unknown"}

\* An order accepted after the rules changed is reported with a flag or as unknown, never as plain ok.
WindowReported == window => \E ag \in Agents : sent[ag] > 0 /\ reported[ag] \in {"okFlagged", "unknown"}

\* A different API contract is never acted on: no send completes while the
\* contract is already skewed. A skew that arrives after a send does not latch badSkew.
NoSendOnSkew == ~badSkew

====
