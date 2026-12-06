---- MODULE DeviceLogin ----
\* js/src/live.js run, command login.
\* verification_uri_complete must have the same origin as the API base, or login stops before poll.
\* A poll that throws anything other than CliError is a blip: the same device code is polled again.
\* A 200 poll with api_key saves the key. The deadline ends the wait without saving.

VARIABLES phase, saved, linkMatchesOrigin
vars == <<phase, saved, linkMatchesOrigin>>

Init ==
  /\ phase = "start"
  /\ saved = FALSE
  /\ linkMatchesOrigin \in {TRUE, FALSE}

RejectForeignLink ==
  /\ phase = "start"
  /\ linkMatchesOrigin = FALSE
  /\ phase' = "refused"
  /\ UNCHANGED <<saved, linkMatchesOrigin>>

PollBlip ==
  /\ phase \in {"start", "polling"}
  /\ linkMatchesOrigin = TRUE
  /\ phase' = "polling"
  /\ UNCHANGED <<saved, linkMatchesOrigin>>

PollSave ==
  /\ phase \in {"start", "polling"}
  /\ linkMatchesOrigin = TRUE
  /\ saved' = TRUE
  /\ phase' = "saved"
  /\ UNCHANGED linkMatchesOrigin

Expire ==
  /\ phase = "polling"
  /\ phase' = "expired"
  /\ UNCHANGED <<saved, linkMatchesOrigin>>

Done ==
  /\ phase \in {"refused", "saved", "expired"}
  /\ UNCHANGED vars

Next == RejectForeignLink \/ PollBlip \/ PollSave \/ Expire \/ Done

Spec == Init /\ [][Next]_vars

ForeignLinkNeverSaves == linkMatchesOrigin = FALSE => saved = FALSE

====
