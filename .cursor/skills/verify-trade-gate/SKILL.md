---
name: verify-trade-gate
description: "Use when a change touches Galore.check, makeOrder, makeRules, or runBot's submit path. Checks whether a brokerage send can happen without an allow decision."
---

# Trade gate

A brokerage send is supposed to happen only after a check returned `allowed`. This check fails on the current code. That failure is a finding. Do not weaken it, and do not change product code to make it pass.

## When a change is in scope

Any edit to `Galore.check` or `#request` in `js/src/index.js`, or to `answer` or the `/v1/bot/next` loop in `js/src/bot.js`.

## Run

`proofs/check-trade-gate.sh`

Needs Node 22 and Java 21. TLC is tla2tools 1.8.0, downloaded by `proofs/tla/tlc.sh` into `proofs/tla/.tlc/` (gitignored).

Exit 0 means the known counterexample is still there: `runBot` submitted once without calling `Galore.check`, and TLC still reports `SentOnlyIfAllowed` violated. Exit 1 means the code or the model no longer shows that, which is either a real change to the product or a broken check. A stack trace or a TLC parse error is a modeling error, not a product bug.

## The property

An order is sent to the brokerage only when the latest `Galore.check` decision is `allowed`.

Counterexample, in the code's words:

1. `runBot` links a bot whose `setupCheck` returns `trading`. `Galore.check` is not called.
2. `/v1/bot/next` returns one request with `method` `submit`.
3. `answer` calls `bot.submit`.

The same trace in `proofs/tla/TradeGate.tla` is `Init` then `RunBotSubmit`, with `decision = "none"` and `submits = 1`.

## Updating the model

`GaloreCheck` is one call to `Galore.check`. `RunBotSubmit` is one `answer` of a `submit` request. If those stop being single steps in the code, split the actions the same way. Move the sync commit below only after the spec still names those functions and both halves of the command have been run.

Read a TLC result with `/statechart`. The chart is `proofs/charts/trade-check.mmd`. The state "Order sent without an allow" breaks `SentOnlyIfAllowed`.

## Coverage

- `js/src/index.js`: `Galore.check` (the decision is recorded, nothing is sent)
- `js/src/bot.js`: `answer`, and the `for` loop in `runBot` that calls it for each request
- Model: `proofs/tla/TradeGate.tla`
- Synced at commit `d8855e4`

Not covered: the hosted practice API's own rule engine, broker `submit` implementations, and what the Galore server decided before it asked for `submit`.
