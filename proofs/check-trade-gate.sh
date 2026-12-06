#!/bin/sh
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root" || exit 2
node proofs/check-trade-gate.mjs || exit 1
out=$(proofs/tla/tlc.sh TradeGate 2>&1)
status=$?
printf '%s\n' "$out"
printf '%s\n' "$out" | grep -q "Invariant SentOnlyIfAllowed is violated" || {
  echo "expected SentOnlyIfAllowed to fail, TLC exit $status" >&2
  exit 1
}
exit 0
