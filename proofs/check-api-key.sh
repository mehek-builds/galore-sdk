#!/bin/sh
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$root" || exit 2
node proofs/check-api-key.mjs
