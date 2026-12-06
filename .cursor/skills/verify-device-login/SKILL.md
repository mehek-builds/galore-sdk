---
name: verify-device-login
description: "Use when a change touches galore login in js/src/live.js. Checks that a foreign approval link never saves a key and that a poll blip does not abort the wait."
---

# Device login

`run` in `js/src/live.js`, command `login`. Bad orderings of the device poll are checked with TLC. The foreign-link guard and the blip retry are also driven through `run`.

## When a change is in scope

Any edit to `run`, the login poll loop, or `origin` in `js/src/live.js`.

## Run

`proofs/check-device-login.sh`

Needs Node 22 and Java 21. TLC is tla2tools 1.8.0 via `proofs/tla/tlc.sh`.

Exit 0 means both the real `run` and TLC accept `ForeignLinkNeverSaves`, and a thrown `TypeError` during poll still reaches a saved key. Exit 1 is a missing guard or a model that no longer matches. A stack trace before the assertion is a modeling error.

## The property

A login whose approval link origin differs from the API origin never writes `credentials.json`.

It holds. `RejectForeignLink` is the `link.origin !== base` throw, which happens before `poll`. `PollBlip` is the `catch` that continues when the error is not a `CliError`. `PollSave` is the 200 poll that writes the file.

## Updating the model

`proofs/tla/DeviceLogin.tla`. One action is one branch of the login loop. The node half uses `expires_in: 1` so a missing guard fails in about a second instead of waiting out the 900 second deadline. Move the sync commit only after both halves have been run.

Read TLC with `/statechart` if you draw this one. There is no committed chart. The login machine is small and has no broken rule.

## Coverage

- `js/src/live.js`: `run` for `login`, `origin`
- Model: `proofs/tla/DeviceLogin.tla`
- Synced at commit `d8855e4`

Not covered: credential file mode, symlink replacement, and the browser open. Those are in `js/test/properties.test.js`.
