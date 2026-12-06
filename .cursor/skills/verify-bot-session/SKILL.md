---
name: verify-bot-session
description: "Use when a change touches runBot's connect, next, 401, or 409 handling. Checks who is allowed to submit and whether a revoke stops new sends."
---

# Bot session

`runBot` in `js/src/bot.js` is the link, poll, and submit loop. Ordering bugs here are checked with TLC. The same properties are also driven through the real function, so removing a guard fails the command.

## When a change is in scope

Any edit to `runBot`, `checkKey`, or `answer` in `js/src/bot.js`.

## Run

`proofs/check-bot-session.sh`

Needs Node 22 and Java 21. TLC is tla2tools 1.8.0 via `proofs/tla/tlc.sh`.

Exit 0 means the real function still refuses `read_only` and `not_accepted` before connect, a 401 on `/v1/bot/next` still throws `revoked` before `submit`, a connect 409 still does not submit, and TLC still reports only `AtMostOneSubmit` as violated. Exit 1 on the node half is a product bug or a deleted guard. A TLC report that names `ReadOnlyNeverSubmits`, `WaitingNeverSubmits`, or `NoSubmitAfterRevoke` is a product bug in the model of the code. A TLC parse error is a modeling error.

## Properties

- A `read_only` or `not_accepted` key never submits. Holds. `StopForAccess` runs from `checkKey` before any fetch.
- A connect 409 never submits and does not keep a session. Holds. `ConnectConflict` matches the 409 branch, which does not read `session` from the body.
- After a 401 on `/v1/bot/next`, no later submit runs. Holds. `PollRevoked` matches the throw that happens before the `for` loop.
- Each linked bot submits at most once. Does not hold.

Counterexample for the last one:

1. `access` is `trading`. `ConnectOk` stores a session (`/v1/bot/connect` returns 200).
2. `PollSubmit`: `/v1/bot/next` returns a `submit` request and `answer` calls `bot.submit`.
3. `PollSubmit` again: a later next returns another `submit`. `runBot` does not remember request ids, so `bot.submit` runs again.

## Updating the model

Actions in `proofs/tla/BotSession.tla` are one branch of the `runBot` loop each. `MaxSubmits` is 2 so the second send is reachable and the first three invariants stay small. Do not raise it to hide `AtMostOneSubmit`. Move the sync commit only after the command has been run against the new code.

Read TLC with `/statechart`. The chart is `proofs/charts/permission-revoke.mmd`. "A second order sent" and "Revoked after a second order" break `AtMostOneSubmit`. "Key revoked" does not: the revoke stops new sends.

Hidden from that chart: the `Done` stutter on stopped and revoked, and steps that stay inside one label. The second send is not hidden.

## Coverage

- `js/src/bot.js`: `checkKey`, `runBot` connect and next branches, `answer`
- Model: `proofs/tla/BotSession.tla`
- Synced at commit `d8855e4`

Not covered: broker `submit` idempotency, the login that `runBot` starts when no key is saved, and in-flight replies already posted when the 401 arrives.
