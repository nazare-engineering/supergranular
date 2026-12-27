# Changelog

## 0.1.0-alpha.5

### Breaking changes

- Raise the minimum supported Node.js version from 24 to 26. Upgrade Node before installing this alpha.

### Fixes

- Build the native storage engine and the bundled WebAssembly module with Blood 0.0.25.

## 0.1.0-alpha.4

### Improvements

- Propagate changed tree boundaries across parents for any batch size. Page scans, diffs and history, and transfer oversized WASM results in one execution. Existence checks skip external payloads. Garbage collection batches hash enumeration and range deletion. Node defers the SQLite writer lock until publication and retries once on contention.

### Fixes

- Collapse reused single-child branches after large deletions so the root matches a full rebuild. TypeScript distinguishes tree roots from revision IDs while accepting raw byte arrays. The persisted format remains v2.

## 0.1.0-alpha.2

- The engine is now written in Blood and included as WebAssembly. The `Storage` interface is the same, and
  files from alpha.1 still open.
- New: `@supergranular/storage/cloudflare` stores data in a Durable Object's own SQLite.
- Appending keys is faster.
- Removed `MemoryPersistence` and the `Persistence` interfaces. The engine only works with SQLite.

Known limits:

- A commit does all its work inside SQLite's write transaction, so other processes wait longer to write.
- `diff` holds all its changes in memory.

## 0.1.0-alpha.1

The first alpha release.

- Commits, snapshots, history, diffs, and range and prefix scans over binary keys and values
- SQLite and in-memory storage
- Garbage collection that keeps the revisions you choose
- Binary format v2. Its blocks start with `SGR`. Files written by earlier development builds, whose blocks
  start with `KBS`, can't be read.

Known limits:

- Only Node 24 or later is supported.
- Appending keys is slower than replacing values.
