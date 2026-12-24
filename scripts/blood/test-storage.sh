#!/usr/bin/env bash
# Checks all Blood code in the workspace and runs blood/storage's own tests.
# Run setup-linux.sh first.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
blood="$HOME/.local/bin/blood"

cd "$(dirname "$0")/../../blood"
"$blood" pkg fetch
"$blood" check
"$blood" test storage
