#!/bin/sh
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root" || exit 2
node proofs/check-device-login.mjs || exit 1
proofs/tla/tlc.sh DeviceLogin
