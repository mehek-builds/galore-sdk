#!/bin/sh
# Run one TLA+ spec with TLC 1.8.0. The jar is cached under proofs/tla/.tlc.
set -e
spec="$1"
if [ -z "$spec" ]; then
  echo "usage: proofs/tla/tlc.sh TradeGate|BotSession|DeviceLogin" >&2
  exit 2
fi
root=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
jar="$root/.tlc/tla2tools-1.8.0.jar"
if [ ! -f "$jar" ]; then
  mkdir -p "$root/.tlc"
  curl -fsSL -o "$jar" "https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar"
fi
cd "$root"
java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers 1 -config "$spec.cfg" "$spec.tla"
