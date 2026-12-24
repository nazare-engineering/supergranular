# Supergranular storage core in Blood (spike)

`hashBlock` and leaf encoding, compiled to WebAssembly and checked against `conformance/storage/v2.json` and the TypeScript reference. `@supergranular/storage` does not use this. Blood is pre-alpha; don't ship it.

**Build on Linux x86-64** (CI or the dev container):

```bash
scripts/blood/setup-linux.sh
scripts/blood/build-wasm.sh
```

**Test on any machine with Node 24.** Without a Blood compiler, download the module CI built for your branch:

```bash
gh run download "$(gh run list --workflow blood-wasm.yml --branch "$(git branch --show-current)" --status success --limit 1 --json databaseId --jq '.[0].databaseId')" \
  --name supergranular-core-wasm --dir blood/storage-core/dist
pnpm build && pnpm test:wasm
```

To change the Blood version, update `package.blood` and `scripts/blood/setup-linux.sh`, including the SHA-256.
