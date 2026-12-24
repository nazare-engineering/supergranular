#!/usr/bin/env bash
# Checks and tests blood/storage, then builds the native program that tests use and the Wasm module
# that packages/storage ships.
# Run setup-linux.sh first.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
export BLOOD_WASM_LD=/usr/bin/wasm-ld-23
blood="$HOME/.local/bin/blood"

cd "$(dirname "$0")/../../blood"
if [ -f package.lock ]; then "$blood" pkg fetch; else "$blood" pkg lock; fi
mkdir -p sqlite-spike/dist
# Run them all even if one fails, so that one run reports every error.
failed=0
"$blood" check || failed=1
"$blood" test storage || failed=1
"$blood" build supergranular_sqlite_native.main -o sqlite-spike/dist/supergranular-sqlite || failed=1
"$blood" build supergranular_sqlite_wasm --emit cdylib --target wasm32-unknown-unknown -o ../packages/storage/wasm/storage.wasm || failed=1
ls -l sqlite-spike/dist ../packages/storage/wasm
exit "$failed"
