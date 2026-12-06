#!/bin/sh
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root" || exit 2
if [ ! -f proofs/tla/.tlc/tla2tools-1.8.0.jar ]; then
  proofs/tla/tlc.sh DeviceLogin >/dev/null
fi
node proofs/check-end-to-end.mjs || exit 1
for inv in RulesInForce OneOrder NoSendAfterAck NoSendOnSkew; do
  cfg="proofs/tla/.check-$inv.cfg"
  cat > "$cfg" <<EOF
SPECIFICATION Spec
CONSTRAINT Bound
INVARIANT $inv
CHECK_DEADLOCK FALSE
EOF
  out=$(cd proofs/tla && java -XX:+UseParallelGC -cp .tlc/tla2tools-1.8.0.jar tlc2.TLC -workers 1 -config ".check-$inv.cfg" EndToEnd.tla 2>&1) || true
  rm -f "$cfg" proofs/tla/*TTrace*
  rm -rf proofs/tla/states
  printf '%s\n' "$out" | grep -q "Invariant $inv is violated" || {
    echo "expected $inv to fail" >&2
    printf '%s\n' "$out" | tail -20 >&2
    exit 1
  }
done
exit 0
