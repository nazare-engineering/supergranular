#!/usr/bin/env bash
# Checks blood/sqlite-spike, then builds its native program and its Wasm module.
# Run setup-linux.sh first.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
export BLOOD_WASM_LD=/usr/bin/wasm-ld-23
blood="$HOME/.local/bin/blood"

cd "$(dirname "$0")/../../blood/sqlite-spike"
if [ -f package.lock ]; then "$blood" pkg fetch; else "$blood" pkg lock; fi
mkdir -p dist
# Run all three even if one fails, so that one run reports every error.
failed=0
"$blood" check || failed=1
"$blood" build supergranular_sqlite_native.main -o dist/supergranular-sqlite || failed=1
"$blood" build supergranular_sqlite_wasm --emit cdylib --target wasm32-unknown-unknown -o dist/supergranular-sqlite.wasm || failed=1
ls -l dist
exit "$failed"
