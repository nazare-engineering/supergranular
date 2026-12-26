# Supergranular

A TS/Blood framework for building intelligent software.

Its goal is to make building AI agents as simple as building React apps. More to share soon.

It's made of small packages that you can use on their own.

Storage is the first one → a versioned key-value store written in Blood.

## Storage

[![npm](https://img.shields.io/npm/v/%40supergranular%2Fstorage/alpha)](https://www.npmjs.com/package/@supergranular/storage)

Storage is a key-value store that keeps its history. Every commit makes a new revision, and you can read any
old one or see what changed between two.

Immutable revisions, structural sharing via Prolly Trees, SQLite persistence. Runs in Node.js and Cloudflare
Durable Objects via WebAssembly, or natively from Blood.

### Why

An agent's knowledge changes all the time: it reads new sources, corrects itself, and builds conclusions on top of
other conclusions. An ordinary database only keeps the latest state. Sooner or later you need to know what the
agent knew when it made a decision, or what changed since its last run, and you end up building history tables,
timestamps and change logs yourself.

Here that's part of the store:

- **See what changed.** Compare any two revisions and get only the differences, so an agent can redo just the work
  that depends on them.
- **Read the past.** Open any revision you've kept and read it as it was, while new commits go on.
- **Don't overwrite someone else's work.** A commit names the revision it's based on, and is refused if another
  one got there first.

If you only need the latest state, use plain SQLite. It's simpler and faster.

### How it works

- **Prolly Trees.** Each revision is a tree of sorted keys, cut into blocks. The content decides where to cut, so
  the same data always gives the same tree, whatever order it was written in.
- **Structural sharing.** Blocks are named by their SHA-256 hash and never change. A commit writes only the blocks
  that differ, and the rest are shared with older revisions. Comparing two revisions skips the blocks they share.
- **SQLite persistence.** Blocks are rows in a SQLite database. Each commit is one transaction, so it's saved
  completely or not at all.
- **One engine.** It's written in Blood and reaches SQLite through three small functions, so the same code runs as
  WebAssembly on the host's SQLite and as a native program.

The [specs](specs/storage) describe the algorithms and the file format.

### Install

| Use it from | Package | Docs |
| --- | --- | --- |
| Node.js and Cloudflare Durable Objects | [`@supergranular/storage` on npm](https://www.npmjs.com/package/@supergranular/storage) | [README](packages/storage/README.md) |
| [Blood](https://blood-lang.org) | `supergranular.storage`, installed from this repo | [README](blood/storage/README.md) |

The npm package includes the engine as WebAssembly, so you don't need Blood.

```sh
npm install @supergranular/storage@alpha
```

```typescript
import { decodeUtf8, encodeKey, encodeUtf8, openStorage } from "@supergranular/storage";

const storage = await openStorage({ path: "./knowledge.sqlite" });

await storage.commit({
  expected: await storage.head(),
  mutations: [{ tag: "put", key: encodeKey("greeting"), value: encodeUtf8("hello") }],
});

const snapshot = await storage.snapshot();
const value = await snapshot.get(encodeKey("greeting"));
console.log(value && decodeUtf8(value)); // hello

snapshot.close();
await storage.close();
```

The API and file format can still change in any release, without a migration. Don't keep your only copy of
important data in it.

### Performance

History has a price. This compares it with a plain SQLite table that keeps none, using 10,000 entries of 128
bytes. Both save every write fully to disk.

| Median ms | Supergranular | Plain SQLite table |
| --- | ---: | ---: |
| Read 1 value | 0.09 | 0.01 |
| Read 100 entries in order | 0.27 | 0.11 |
| Change 1 value | 1.0 | 0.2 |
| Change 100 values, spread out | 19 | 1.1 |
| List those 100 changes | 13 | — |
| Load all 10,000 entries | 22 | 20 |

Revisions share the data they have in common. The 10,000 entries take 2.0 MB, and 1,000 more commits that each
change one value bring that to 11.9 MB. A full copy for each commit would take about 2 GB.

#### TypeScript and Blood

We first wrote the engine in TypeScript and then ported it to Blood. Both write the same files. These are the same
tree operations in each, without the work of making a revision. It's a separate benchmark, so don't compare its
times with the table above:

| Median ms | TypeScript | Blood in Node (Wasm) | Blood, native |
| --- | ---: | ---: | ---: |
| Read 1 value | 0.14 | 0.13 | 0.05 |
| Read 100 entries in order | 0.42 | 0.29 | 0.11 |
| Change 1 value | 0.63 | 0.67 | 0.65 |
| Add 1 key at the end | 2.1 | 1.2 | 1.0 |
| Change 100 values, spread out | 16 | 17 | 15 |
| Load 10,000 entries | 21 | 19 | 14 |

In Node, Blood is about as fast as TypeScript, and faster at scans and adding keys at the end. As a native program,
it reads about 3 times faster than TypeScript. The native program also uses Blood's own SQLite, `bsqlite`, which may
explain part of the difference.

Everything here was measured in one run with Node 24 on GitHub's servers. To run it yourself, after `pnpm build`:
`node benchmarks/storage/plain-sqlite.mjs` and `node blood/tests/benchmark.mjs`. There are also [results from Cloudflare](blood/tests/README.md#benchmark-on-cloudflare).

## Development

You need Node 24 or later and pnpm.

```sh
pnpm install
pnpm build
pnpm test
```

You only need Blood to change the engine. It runs on Linux and Apple Silicon Macs: see
[Build and test](blood/tests/README.md#build-and-test).

## License

Apache-2.0.

Built by [Nazare Engineering](https://nazare.engineering).

## Releasing storage

Use [the alpha release guide](scripts/release/README.md) to add changesets, preview a package, and prepare a release for review.
