# Blood engine tests

Builds and tests [`blood/storage`](../storage/README.md), the storage engine, as a native program and as
Wasm inside Node and a Durable Object. Files and revision ids are the same as TypeScript's.
`packages/storage` ships the Wasm build. Its TypeScript engine, in `src/reference/`, is only for comparison.

> **Warning:** don't open a file with the native program while anything that uses real SQLite has it
> open, such as Node, the TypeScript engine or `sqlite3`. A bug in `bsqlite` 0.0.22 can then lose a saved
> commit, even if the native program only reads, and `PRAGMA integrity_check` still says `ok`. See
> [anomalyco/blood#4048](https://github.com/anomalyco/blood/issues/4048). Using the file one after the
> other is fine. TypeScript and the Wasm build can share a file, because both use real SQLite.

| Path | What it is |
|---|---|
| `../storage/` | The storage package. Its engine reaches SQLite only through the `Sql` service |
| `../storage/tree.blood` | The tree code, ported from `packages/storage/src/reference/prolly.ts` |
| `../storage/engine.blood` | Revisions, commits, history and garbage collection, ported from `engine.ts` |
| `native/` | A command-line program that runs the engine on a file with `bsqlite`, Blood's own SQLite |
| `../wasm/` | The engine as Wasm. It imports four SQL functions from its host |
| `worker/` | The Durable Object and its tests |
| `scenarios.mjs` | The checks that every host must pass |
| `tree-scenarios.mjs` | More of them, comparing trees with the TypeScript ones |
| `engine-scenarios.mjs` | Compares revisions, history and garbage collection with TypeScript |
| `storage-scenarios.mjs` | Compares the `Storage` interface with TypeScript |
| `benchmark.mjs` | Times the same tree operations on every host |

The Wasm build doesn't use `bsqlite`: in Wasm, that package has no durable storage. Each host starts
and rolls back its own transactions, because Durable Objects don't allow `BEGIN`.

## Differences from the TypeScript engine

- SQLite must be synchronous. There is no async `Persistence` interface to implement.
- A commit builds its tree inside the write transaction, and garbage collection also marks inside it.
  TypeScript does both before taking the write lock, so other processes wait longer here.
- `diff` holds all changes in memory. Scans are read in parts of about 64 KiB.
- In Node, a snapshot of a file has its own read transaction, as in TypeScript. A Durable Object and an
  in-memory database have only one connection, so garbage collection keeps the trees that open snapshots
  read. The native program has no snapshots that last between commands.

`bsqlite` 0.0.22 reads a whole table for each `DELETE` or `UPDATE` that names a row by a `BLOB` key
([anomalyco/blood#3814](https://github.com/anomalyco/blood/issues/3814)), so garbage collection deletes
blocks in batches.

## Build and test

### On a Mac

You need an Apple Silicon Mac, Node 24 or later and pnpm. Install LLVM and the Blood version this repo uses:

```sh
brew install llvm lld

archive=blood-0.0.22-macos-arm64.tar.gz
curl -fLO "https://github.com/anomalyco/blood/releases/download/v0.0.22/$archive"
echo "c25990eff1787df0a1be04a66173f5f46c32d0c9c90766ec3b28a70d6f17d5c4  $archive" | shasum -a 256 -c - &&
  mkdir -p ~/.local/bin ~/.local/blood-0.0.22 &&
  tar -xzf "$archive" -C ~/.local/blood-0.0.22 &&
  ln -sfn ~/.local/blood-0.0.22/blood ~/.local/bin/blood
```

With `~/.local/bin` on your `PATH`, build the Wasm module and TypeScript, and run the tests:

```sh
pnpm install
scripts/blood/test-mac.sh
```

It skips the native program, which CI builds and tests.

### On Linux x86-64

```sh
scripts/blood/setup-linux.sh
scripts/blood/test-storage.sh
scripts/blood/build.sh
```

Then test, from the repository root:

```sh
pnpm install && pnpm build
node --test blood/tests/node.test.mjs
cd blood/tests/worker && pnpm install && pnpm test
```

`pnpm --filter @supergranular/storage test` runs the package's own tests on this engine, and those that use
only the public interface on the TypeScript engine too.

### Commit the Wasm module

The Wasm module is committed as `packages/storage/wasm/storage.wasm`. After changing the Blood code, commit the
module you built with it. CI fails if it doesn't match its own build. If that happens, commit the one CI built:

```sh
rm packages/storage/wasm/storage.wasm
gh run download RUN_ID -n storage-wasm -D packages/storage/wasm
```

`node blood/tests/benchmark.mjs` compares speeds. CI adds its own table, which includes the
native program, to each run's summary.

## Benchmark on Cloudflare

`worker/src/benchmark.js` is a separate Worker that measures the engine in a real Durable Object. It
makes its own data, up to about 13 MB, and deletes it at the end. `pnpm test` runs it locally, and
`pnpm benchmark:check` builds it without deploying. To run it on Cloudflare, from `worker/`:

```sh
pnpm exec wrangler login
pnpm exec wrangler deploy --config wrangler.benchmark.jsonc
openssl rand -hex 32 # Use this as the token.
pnpm exec wrangler secret put BENCHMARK_TOKEN --config wrangler.benchmark.jsonc
curl -X POST -H "Authorization: Bearer TOKEN" https://supergranular-storage-benchmark.SUBDOMAIN.workers.dev
pnpm exec wrangler delete --config wrangler.benchmark.jsonc # When finished.
```

Until the token is set, it refuses every request. A run reads about 29,000 rows and writes about 4,000.
Cloudflare's free plan allows 5 million and 100,000 a day.

A Worker's clock stands still while its code runs, so the Worker times its calls to the object. Each
time includes the trip to the object and, for writes, the wait until Cloudflare has saved them.
Compare the times with the empty call.

### Results

Three runs on 2026-12-24, from one location. An empty call to the object took 62–76 ms. The table shows
each operation's median time minus the empty call's in the same run, and the rows one call used.

| Operation | Extra ms | Rows read | Rows written |
|---|---:|---:|---:|
| Get 1 value | 1–10 | 6 | 0 |
| Get 100 values | 22–40 | 402 | 0 |
| Scan 100 entries | 1–10 | 9 | 0 |
| Scan 10,530 entries | 69–116 | 746 | 0 |
| Diff a commit of 100 keys | 32–55 | 416 | 0 |
| Replace 1 value | 17–24 | 8 | 6 |
| Append 1 key | 18–26 | 41 | 6 |
| Change 100 keys | 71–94 | 148.5 | 145 |
| Load 10,000 entries | 206–225 | 7 | 268 |
| Collect garbage, before batching | 541–582 | 5,758 | 1,726 |
| Restart with data | 185–243 | 3 | 0 |

- The trip to the object takes longer than most operations. Code that runs inside the same object skips it.
- The row counts were the same as in a local run, so row costs can be checked without deploying:
  `pnpm test --project benchmark --reporter=default` prints the table.
- These runs used a build from before garbage was deleted in batches. Garbage collection now reads 10,936
  rows in a local run and still writes 1,726. Its time on Cloudflare hasn't been measured again. The other
  row counts are unchanged.
- Garbage collection writes the most rows, because Cloudflare counts each deleted row as written.
- Not measured: CPU time, memory, several clients at once, or databases over 13 MB.
