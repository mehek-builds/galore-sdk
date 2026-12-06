#!/bin/sh
# Replay the gate, then check that TLC finds no violation of the four promises.
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root" || exit 2
jar="proofs/tla/.tlc/tla2tools-1.8.0.jar"
if [ ! -f "$jar" ]; then
  mkdir -p proofs/tla/.tlc
  curl -fsSL -o "$jar" "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar"
fi
node proofs/check-end-to-end.mjs || exit 1
for inv in TypeOK RulesInForce OneOrder NoSendAfterAck NoSendOnSkew; do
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
  printf '%s\n' "$out" | grep -q "Invariant $inv is violated" && {
    echo "invariant $inv failed" >&2
    printf '%s\n' "$out" | tail -30 >&2
    exit 1
  }
  printf '%s\n' "$out" | grep -q "No error has been found" || {
    echo "TLC did not accept $inv" >&2
    printf '%s\n' "$out" | tail -30 >&2
    exit 1
  }
done
exit 0
