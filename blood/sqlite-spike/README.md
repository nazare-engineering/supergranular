# Blood SQLite spike

Tests whether one Blood storage package can run both as a native program and inside a Durable
Object. It has the whole `@kbs/storage` engine: blocks, trees, revisions, commits, history, diffs,
snapshots and garbage collection. Files and revision ids are the same as TypeScript's.
`packages/storage` still uses its TypeScript engine.

> **Warning:** don't open a file with the native program while anything that uses real SQLite has it
> open, such as Node, the TypeScript engine or `sqlite3`. A bug in `bsqlite` 0.0.22 can then lose a saved
> commit, even if the native program only reads, and `PRAGMA integrity_check` still says `ok`. See
> [anomalyco/blood#4048](https://github.com/anomalyco/blood/issues/4048). Using the file one after the
> other is fine. TypeScript and the Wasm build can share a file, because both use real SQLite.

| Path | What it is |
|---|---|
| `store/` | The shared KBS code. It reaches SQLite only through its `Sql` service |
| `store/tree.blood` | The tree code, ported from `packages/storage/src/prolly.ts` |
| `store/engine.blood` | Revisions, commits, history and garbage collection, ported from `engine.ts` |
| `native/` | A command-line program that runs `store` on a file with `bsqlite`, Blood's own SQLite |
| `wasm/` | `store` as Wasm. It imports four SQL functions from its host |
| `host.mjs` | Connects the Wasm module to Node's or a Durable Object's SQLite |
| `storage.mjs` | The `Storage` interface of `@kbs/storage`, on top of `host.mjs` |
| `node.mjs` | `openStorage` and `createMemoryStorage` for Node |
| `worker/` | The Durable Object and its tests |
| `scenarios.mjs` | The checks that every host must pass |
| `tree-scenarios.mjs` | More of them, comparing trees with the TypeScript ones |
| `engine-scenarios.mjs` | Compares revisions, history and garbage collection with TypeScript |
| `storage-scenarios.mjs` | Compares the `Storage` interface with TypeScript |
| `use-blood.mjs` | Runs `@kbs/storage`'s own tests on this engine |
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

To run the storage package's own tests on this engine:

```sh
cd packages/storage && pnpm exec tsc --project tsconfig.test.json && cd dist-test
node --import ../../../blood/sqlite-spike/use-blood.mjs --test \
  memory.test.js sqlite.test.js retention.test.js payload.test.js
```

In those files, parts that import TypeScript internals, such as `./engine.js`, still test TypeScript.

`node blood/sqlite-spike/benchmark.mjs` compares speeds. CI adds its own table, which includes the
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
curl -X POST -H "Authorization: Bearer TOKEN" https://kbs-storage-benchmark.SUBDOMAIN.workers.dev
pnpm exec wrangler delete --config wrangler.benchmark.jsonc # When finished.
```

Until the token is set, it refuses every request. A run reads about 24,000 rows and writes about 4,000.
Cloudflare's free plan allows 5 million and 100,000 a day.

A Worker's clock stands still while its code runs, so the Worker times its calls to the object. Each
time includes the trip to the object and, for writes, the wait until Cloudflare has saved them.
Compare the times with the empty call.
