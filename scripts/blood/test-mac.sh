#!/usr/bin/env bash
# Builds storage.wasm and TypeScript, then runs every test, on an Apple Silicon Mac.
# Needs Blood, pnpm, and `brew install llvm lld`.
set -euo pipefail

export BLOOD_CC="${BLOOD_CC:-/opt/homebrew/opt/llvm/bin/clang}"
export BLOOD_WASM_LD="${BLOOD_WASM_LD:-/opt/homebrew/bin/wasm-ld}"

root=$(cd "$(dirname "$0")/../.." && pwd)
wasm="$root/packages/storage/wasm/storage.wasm"
logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT

for tool in blood pnpm node "$BLOOD_CC" "$BLOOD_WASM_LD"; do
  command -v "$tool" >/dev/null || { echo "Missing: $tool" >&2; exit 1; }
done

names=()
pids=()
start() { # start NAME COMMAND...: runs a step in the background, and keeps its output in a log.
  local name=$1
  shift
  "$@" >"$logs/$name" 2>&1 &
  names+=("$name")
  pids+=("$!")
}
finish() { # Waits for all steps, and shows the output of those that failed.
  local failed=0 i
  for i in "${!pids[@]}"; do
    if wait "${pids[$i]}"; then
      echo "ok      ${names[$i]}"
    else
      failed=1
      echo "FAILED  ${names[$i]}"
      cat "$logs/${names[$i]}"
    fi
  done
  names=()
  pids=()
  return "$failed"
}

build_wasm() {
  cd "$root/blood" && blood pkg fetch && blood check &&
    mkdir -p tests/dist &&
    blood build supergranular_sqlite_native.main -o tests/dist/supergranular-sqlite &&
    blood build supergranular_sqlite_wasm --emit cdylib --target wasm32-unknown-unknown -o "$logs/storage.wasm"
}
test_blood() { cd "$root/blood" && blood test storage; }
test_worker() {
  cd "$root/blood/tests/worker" && pnpm install --frozen-lockfile && pnpm test
}

cd "$root"
start wasm-build build_wasm
start typescript-build pnpm build
finish

# Replace the module only after a complete build.
if cmp -s "$logs/storage.wasm" "$wasm"; then
  echo "        storage.wasm is unchanged"
else
  cp "$logs/storage.wasm" "$wasm"
  echo "        storage.wasm changed: commit it with the Blood code"
fi

start blood-tests test_blood
start package-tests pnpm --filter @supergranular/storage test
start properties pnpm storage:properties local
start node-tests node --test blood/tests/node.test.mjs
start worker-tests test_worker
finish
