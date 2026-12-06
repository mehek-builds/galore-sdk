#!/bin/sh
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root" || exit 2
node proofs/check-bot-session.mjs || exit 1
out=$(proofs/tla/tlc.sh BotSession 2>&1)
status=$?
printf '%s\n' "$out"
printf '%s\n' "$out" | grep -q "Invariant AtMostOneSubmit is violated" || {
  echo "expected AtMostOneSubmit to fail, TLC exit $status" >&2
  exit 1
}
printf '%s\n' "$out" | grep -q "Invariant ReadOnlyNeverSubmits is violated" && exit 1
printf '%s\n' "$out" | grep -q "Invariant NoSubmitAfterRevoke is violated" && exit 1
printf '%s\n' "$out" | grep -q "Invariant WaitingNeverSubmits is violated" && exit 1
exit 0
