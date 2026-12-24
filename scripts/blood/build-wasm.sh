#!/usr/bin/env bash
# Checks, tests and builds blood/storage-core/dist/kbs-core.wasm. Run setup-linux.sh first.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
export BLOOD_WASM_LD=/usr/bin/wasm-ld-23
blood="$HOME/.local/blood-0.0.22/blood"

cd "$(dirname "$0")/../../blood/storage-core"
"$blood" check
"$blood" test
mkdir -p dist
"$blood" build kbs_core --emit cdylib --target wasm32-unknown-unknown -o dist/kbs-core.wasm
ls -l dist/kbs-core.wasm
