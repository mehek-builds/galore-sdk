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
# One TLC run checks every promise. The reachable states are the same whichever invariant is named, so a run per invariant
# explores them again for nothing. TLC names the first invariant that breaks.
cfg="proofs/tla/.check-all.cfg"
{
  echo "SPECIFICATION Spec"
  echo "CONSTRAINT Bound"
  for inv in TypeOK RulesInForce OneOrder NoSendAfterAck NoSendOnSkew NoFalseNotSent SentReported WindowReported; do
    echo "INVARIANT $inv"
  done
  echo "CHECK_DEADLOCK FALSE"
} > "$cfg"
out=$(cd proofs/tla && java -XX:+UseParallelGC -cp .tlc/tla2tools-1.8.0.jar tlc2.TLC -workers 1 -config .check-all.cfg EndToEnd.tla 2>&1) || true
rm -f "$cfg" proofs/tla/*TTrace*
rm -rf proofs/tla/states
printf '%s\n' "$out" | grep -q "No error has been found" || {
  printf '%s\n' "$out" | grep "is violated" >&2 || echo "TLC did not accept the spec" >&2
  printf '%s\n' "$out" | tail -30 >&2
  exit 1
}
[ "$1" = "--mutants" ] || exit 0
# Each mutant reintroduces one bug; TLC must find the named invariant violated.
mutant() {
  name=$1 inv=$2 expr=$3
  mkdir -p proofs/tla/.mutant
  sed "$expr" proofs/tla/EndToEnd.tla > proofs/tla/.mutant/EndToEnd.tla
  cmp -s proofs/tla/EndToEnd.tla proofs/tla/.mutant/EndToEnd.tla && { echo "mutant $name did not change the spec" >&2; exit 1; }
  printf 'SPECIFICATION Spec\nCONSTRAINT Bound\nINVARIANT %s\nCHECK_DEADLOCK FALSE\n' "$inv" > proofs/tla/.mutant/m.cfg
  out=$(cd proofs/tla/.mutant && java -XX:+UseParallelGC -cp ../.tlc/tla2tools-1.8.0.jar tlc2.TLC -workers 1 -config m.cfg EndToEnd.tla 2>&1) || true
  rm -rf proofs/tla/.mutant
  printf '%s\n' "$out" | grep -q "Invariant $inv is violated" || { echo "mutant $name was not caught by $inv" >&2; exit 1; }
  echo "mutant $name: caught by $inv"
}
mutant handoff-after-401 NoSendAfterAck '/^HandOff(ag) ==/,/^$/{/~acked/d;}'
mutant abort-after-handoff NoFalseNotSent '/^AbortSubmit(ag) ==/,/^$/s/phase\[ag\] = "inflight"/phase[ag] \\in {"inflight", "committed"}/'
mutant unflagged-window WindowReported '/^FinishCommitted(ag) ==/,/^$/s/IF Fresh \/\\ ~acked THEN "ok" ELSE "okFlagged"/"ok"/'
exit 0
