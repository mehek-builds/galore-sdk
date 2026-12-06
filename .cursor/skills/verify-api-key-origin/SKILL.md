---
name: verify-api-key-origin
description: "Use when a change touches apiKey or GALORE_API_KEY handling in js/src/live.js. Checks that a key is returned only for its own origin."
---

# API key origin

This is a per-input property of `apiKey`, not an ordering question, so the check runs the real function. There is no TLA+ model.

## When a change is in scope

Any edit to `apiKey`, `origin`, or `credentialsPath` in `js/src/live.js`.

## Run

`proofs/check-api-key.sh`

Needs Node 22. No Java.

Exit 0 means every host in the script other than `https://connect.trygalore.com` throws for `GALORE_API_KEY`, the default origin returns the key, and a saved key is returned only when `saved.origin` equals the request origin. Exit 1 is a removed guard. A thrown `TypeError` from a bad import is a modeling error.

## The property

`GALORE_API_KEY` is returned only for `DEFAULT_ORIGIN` or `GALORE_KEY_ORIGIN`, and a saved key is returned only when its stored origin equals the request origin.

It holds on the hosts in `proofs/check-api-key.mjs`: `evil.example`, `connect.trygalore.com.evil`, `localhost`, and `127.0.0.1`, plus one saved-key pair.

## Updating the check

Add a host to the list when a new origin form appears in `origin`. Do not delete a host to make a failure go away. Move the sync commit only after the command has been run.

## Coverage

- `js/src/live.js`: `apiKey`, `origin`
- Synced at commit `PENDING`

Not covered: every string `origin()` can parse. The property tests in `js/test/properties.test.js` sample more domains with fast-check 4.5.3.
