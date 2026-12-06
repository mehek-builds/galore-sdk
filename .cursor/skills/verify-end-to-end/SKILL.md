---
name: verify-end-to-end
description: "Use when a change touches the path from Galore.check or runBot to a brokerage send. Checks the distributed trade: rules, retries, revocation, and contract mismatch together."
---

# End to end

`proofs/tla/EndToEnd.tla` is the whole path this repo can see: the SDK check, two bot connectors, the Galore account, and the brokerage. Four promises fail on the current code. Those failures are findings. Do not weaken them, and do not change product code to make them pass.

## When a change is in scope

Any edit to `Galore.check` in `js/src/index.js`, or to `runBot` or `answer` in `js/src/bot.js`.

## Run

`proofs/check-end-to-end.sh`

Needs Node 22 and Java 21. TLC is tla2tools 1.8.0, downloaded by `proofs/tla/tlc.sh` into `proofs/tla/.tlc/` (gitignored).

Exit 0 means each of `RulesInForce`, `OneOrder`, `NoSendAfterAck`, and `NoSendOnSkew` is still violated by TLC, the same four outcomes still happen when `runBot` is driven, and a `read_only` key still does not submit. Exit 1 means a finding disappeared or the `read_only` guard is gone. A TLC parse error or a stack trace before an assertion is a modeling error, not a product bug.

The model explores two connectors (`a` and `b`), at most two finished sends each, and not both a contract mismatch and a lost reply in the same run (`Bound`). That bound is 2,856 states. It does not hide any of the four findings.

## Properties

Each sentence is the invariant. TLC's shortest path is the one below. The node half of the command replays the client steps.

- No order reaches the brokerage unless the rules in force at that moment allowed it. **Counterexample.** The approved rules change, a bot links, Galore asks for the order, the broker link starts the send, and the brokerage receives it. `ChangeRules` is the person editing rules in Galore, which this repo does not implement. `BeginSubmit` is `answer` in `js/src/bot.js`, and it does not read the rules. The replay calls `Galore.check`, gets `stopped`, then `runBot` still calls `bot.submit`.
- A retried request never produces two brokerage orders. **Counterexample.** One bot links, Galore asks, the send finishes, Galore asks again, and the brokerage receives a second order. `runBot` does not remember request ids. The replay is two `/v1/bot/next` responses, each with one `submit`.
- A revoked permission is never honoured after revocation is acknowledged. **Counterexample.** The send is in flight, the 401 arrives, then `bot.submit` resolves. The 401 throw does not cancel work already started. The replay holds `bot.submit` open, waits for the `revoked` error, then lets the send finish. `sentCount` goes from 0 to 1 after the error.
- A different API contract is never acted on. **Counterexample.** The contract is marked mismatched, the bot links, Galore asks, and the brokerage receives the order. `runBot` does not read a contract version. The connect body this SDK posts has no version field, and a response that carries `contractVersion: 2` is still submitted.

`DropReply` is the reply POST's `.catch`. It does not by itself create a second order. A lost reply is one reason the server may ask again. The client also accepts a second ask when the first reply succeeded.

## Updating the model

`Deliver` is one `/v1/bot/next` submit request. `BeginSubmit` and `FinishSubmit` are the start and the resolution of one `bot.submit` call. If `runBot` starts cancelling in-flight sends on 401, `FinishSubmit` must refuse when `acked` is true. Move the sync commit below only after `proofs/check-end-to-end.sh` has been run.

Read TLC with `/statechart`. The chart is `proofs/charts/end-to-end.mmd`. The full graph is larger than the drawing budget, so the chart is the bug paths: 7 states and 9 arrows. "Sent against the rules", "Sent after the key was revoked", and "A second order sent" break a rule. Steps that stay inside "Proposed", and `DropReply`, are not separate arrows.

## Coverage

- `js/src/index.js`: `Galore.check`
- `js/src/bot.js`: `runBot` connect, next, 401, and the `answer` submit call
- Not in this repo, named as such in the spec: `ChangeRules`, and the server's choice to put `submit` on `/v1/bot/next`
- Synced at commit `PENDING`

Not covered: the hosted rule engine's own decision, broker idempotency inside `bots/*.mjs`, credential file mode, and a 409 between two connectors. The 409 case stays in `verify-bot-session`.
