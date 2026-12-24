# Blood SQLite spike

Tests whether one Blood storage package can run both as a native program and inside a Durable
Object. It covers blocks, roots, atomic publishing and trees, including large values, scans and
diffs. It doesn't cover revisions, snapshots or garbage collection.

| Path | What it is |
|---|---|
| `store/` | The shared KBS code. It reaches SQLite only through its `Sql` service |
| `store/tree.blood` | The tree code, ported from `packages/storage/src/prolly.ts` |
| `native/` | A command-line program that runs `store` on a file with `bsqlite`, Blood's own SQLite |
| `wasm/` | `store` as Wasm. It imports four SQL functions from its host |
| `host.mjs` | Connects the Wasm module to Node's or a Durable Object's SQLite |
| `worker/` | The Durable Object and its tests |
| `scenarios.mjs` | The checks that every host must pass |
| `tree-scenarios.mjs` | More of them, comparing trees with the TypeScript ones |
| `benchmark.mjs` | Times the same tree operations on every host |

The Wasm build doesn't use `bsqlite`: in Wasm, that package has no durable storage. Each host starts
and rolls back its own transactions, because Durable Objects don't allow `BEGIN`.

## Build and test

Blood needs Linux, so CI builds both files. On Linux:

```sh
scripts/blood/setup-linux.sh
scripts/blood/build-sqlite-spike.sh
```

On a Mac, download the Wasm module from CI. The native tests are skipped there.

```sh
rm -rf blood/sqlite-spike/dist
gh run download RUN_ID -n kbs-sqlite-spike -D blood/sqlite-spike
```

Then, from the repository root:

```sh
pnpm install && pnpm build
node --test blood/sqlite-spike/node.test.mjs
cd blood/sqlite-spike/worker && pnpm install && pnpm test
```

`node blood/sqlite-spike/benchmark.mjs` compares speeds. CI adds its own table, which includes the
native program, to each run's summary.
