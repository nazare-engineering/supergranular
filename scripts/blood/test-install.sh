#!/usr/bin/env bash
# Installs blood/storage from GitHub into a new project, as a user would, and runs the README's example.
# Usage: test-install.sh COMMIT. The commit must be on GitHub.
set -euo pipefail

export BLOOD_CC=/usr/bin/clang-23
blood="$HOME/.local/bin/blood"
readme="$(cd "$(dirname "$0")/../../blood/storage" && pwd)/README.md"
project=$(mktemp -d)
trap 'rm -rf "$project"' EXIT
cd "$project"

printf 'Package {\n    name: "app"\n    entry: "app.main"\n}\n' > package.blood
"$blood" pkg add "github:nazare-engineering/supergranular@$1" --name supergranular.storage --path blood/storage --dry-run || true

# The README's lines, for this commit.
{
  printf 'Package {\n    name: "app"\n    entry: "app.main"\n'
  awk '/^```blood$/ { block++; next } /^```$/ { inside = 0; next } block == 1 && !done { print } /^grants:/ { done = 1 }' "$readme" |
    sed "s/tag: \".*\"/rev: \"$1\"/"
  printf '}\n'
} > package.blood
awk '/^```blood$/ { block++; next } /^```$/ { if (block == 2) exit } block == 2' "$readme" > app.blood
cat package.blood

"$blood" pkg lock
"$blood" check
"$blood" build app.main -o app
[ "$(./app 2>&1)" = hello ]
[ "$(./app 2>&1)" = hello ]
echo "The example works, on a new file and on an existing one."
