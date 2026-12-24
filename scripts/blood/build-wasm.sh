#!/usr/bin/env bash
# Checks, tests and builds blood/storage-core/dist/supergranular-core.wasm. Run setup-linux.sh first.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
export BLOOD_WASM_LD=/usr/bin/wasm-ld-23
blood="$HOME/.local/bin/blood"

cd "$(dirname "$0")/../../blood/storage-core"
"$blood" check
"$blood" test
mkdir -p dist
"$blood" build supergranular_core --emit cdylib --target wasm32-unknown-unknown -o dist/supergranular-core.wasm
ls -l dist/supergranular-core.wasm
