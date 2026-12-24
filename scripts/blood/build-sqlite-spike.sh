#!/usr/bin/env bash
# Checks blood/sqlite-spike, then builds its native program and its Wasm module.
# Run setup-linux.sh first.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
export BLOOD_WASM_LD=/usr/bin/wasm-ld-23
blood="$HOME/.local/bin/blood"

cd "$(dirname "$0")/../../blood/sqlite-spike"
"$blood" pkg fetch
"$blood" check
mkdir -p dist
"$blood" build kbs_sqlite_native.main -o dist/kbs-sqlite
"$blood" build kbs_sqlite_wasm --emit cdylib --target wasm32-unknown-unknown -o dist/kbs-sqlite.wasm
ls -l dist
