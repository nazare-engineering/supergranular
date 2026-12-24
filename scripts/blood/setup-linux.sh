#!/usr/bin/env bash
# Installs the pinned Blood compiler and Clang/LLD 23 on Ubuntu 24.04 x86-64.
# Used by CI and the dev container. Clang 18, Ubuntu's default, can't build Blood's Wasm output.
set -euo pipefail

version=0.0.22
sha256=f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b
llvm=23
llvm_key=6084F3CF814B57C1CF12EFD515CF4D18AF4F7421
target="$HOME/.local/blood-$version"

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "Blood $version setup supports Linux x86-64 only, not $(uname -sm)." >&2
  exit 1
fi
if ! grep -qw avx2 /proc/cpuinfo || ! grep -qw bmi2 /proc/cpuinfo; then
  echo "Blood needs a CPU with AVX2 and BMI2." >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

install_llvm() {
  if [ -x "/usr/bin/clang-$llvm" ] && [ -x "/usr/bin/wasm-ld-$llvm" ]; then return; fi
  curl -fsSL --retry 3 https://apt.llvm.org/llvm-snapshot.gpg.key -o "$tmp/llvm.key"
  gpg --show-keys --with-colons "$tmp/llvm.key" | grep -q "^fpr:.*:$llvm_key:" ||
    { echo "Unexpected apt.llvm.org signing key." >&2; return 1; }
  sudo gpg --dearmor --yes -o /usr/share/keyrings/apt-llvm.gpg "$tmp/llvm.key"
  echo "deb [signed-by=/usr/share/keyrings/apt-llvm.gpg] https://apt.llvm.org/noble/ llvm-toolchain-noble-$llvm main" |
    sudo tee "/etc/apt/sources.list.d/apt-llvm-$llvm.list" >/dev/null
  sudo apt-get update -qq
  sudo apt-get install -yqq --no-install-recommends "clang-$llvm" "lld-$llvm"
}

install_blood() {
  if [ -x "$target/blood" ]; then return; fi
  local archive="$tmp/blood.tar.gz"
  curl -fsSL --retry 3 -o "$archive" \
    "https://github.com/anomalyco/blood/releases/download/v$version/blood-$version-linux-x86_64.tar.gz"
  echo "$sha256  $archive" | sha256sum -c -
  mkdir -p "$tmp/blood" "$(dirname "$target")"
  tar -xzf "$archive" -C "$tmp/blood"
  mv "$tmp/blood" "$target"
}

# Independent downloads, so run them together.
install_llvm &
llvm_job=$!
install_blood &
blood_job=$!
wait "$llvm_job"
wait "$blood_job"

mkdir -p "$HOME/.local/bin"
ln -sfn "$target/blood" "$HOME/.local/bin/blood"
"$HOME/.local/bin/blood" --version
"/usr/bin/clang-$llvm" --version | head -1
