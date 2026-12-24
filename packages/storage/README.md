# @supergranular/storage

Embedded, versioned byte-key/byte-value storage for Supergranular.

> **Alpha.** The API and the file format can change in any release, without a migration. Don't keep your
> only copy of important data in it.

## Install

```sh
npm install @supergranular/storage@alpha
```

It has no dependencies and is an ES module. It runs on Node 24 or later, with Node's built-in SQLite, and in
Cloudflare Durable Objects. The engine is written in [Blood](https://blood-lang.org) and included as
WebAssembly, so you don't need Blood.

## Capabilities

- Binary keys and values
- Unsigned lexicographic key ordering
- Immutable revisions and historical snapshots
- Linear history and whole-head optimistic concurrency
- Ordered atomic mutations
- Range, reverse, limit, and prefix scans
- Net revision diffs
- Defensive byte-buffer ownership
- Typed storage exceptions
- Binary block format v2 with separate payload blocks for values of 64 KiB or more
- SHA-256 content addressing
- Deterministic content-defined Prolly Tree chunking
- Structural sharing between revisions
- In-memory storage for tests
- SQLite files with WAL, full synchronous durability, foreign keys, and atomic publication
- Cloudflare Durable Objects
- Configurable revision retention and atomic mark/sweep garbage collection

## In-memory example

```typescript
import {
  createMemoryStorage,
  decodeUtf8,
  encodeKey,
  encodeUtf8,
} from "@supergranular/storage";

const storage = createMemoryStorage();
const expected = await storage.head();
const outcome = await storage.commit({
  expected,
  mutations: [
    {
      tag: "put",
      key: encodeKey("message/m001"),
      value: encodeUtf8("Example message"),
    },
  ],
});

if (outcome.tag === "committed") {
  const snapshot = await storage.snapshot(outcome.revision);
  const value = await snapshot.get(encodeKey("message/m001"));
  console.log(value && decodeUtf8(value));
}

await storage.close();
```

## SQLite example

```typescript
import { openStorage } from "@supergranular/storage";

const storage = await openStorage({ path: "./knowledge.sqlite" });
// Use the same Storage interface as the memory backend.
await storage.close();
```

## Cloudflare example

```typescript
import { DurableObject } from "cloudflare:workers";
import { decodeUtf8, encodeKey, openStorage } from "@supergranular/storage/cloudflare";

export class Knowledge extends DurableObject {
  #storage = openStorage(this.ctx.storage);

  async read(key: string) {
    const snapshot = await this.#storage.snapshot();
    try {
      const value = await snapshot.get(encodeKey(key));
      return value && decodeUtf8(value);
    } finally {
      snapshot.close();
    }
  }
}
```

The class must use SQLite, so list it under `new_sqlite_classes` in your Wrangler configuration. Each object
is one store. Open it once per object, because garbage collection only knows about snapshots of the storage
it's called on. Reads are fastest from code inside the same object, because each call to an object is a
network trip.

## Retention and garbage collection

```typescript
await storage.collectGarbage({
  keepLatest: 100,
  retain: [importantRevision],
});
```

`keepLatest` must be at least one. Explicitly retained revisions keep their revision record and state tree. Parent revisions outside retention become unavailable, and history stops at the retention boundary.

### Snapshot lifetime

An open snapshot remains readable even if another connection prunes its revision. A new request for that revision then fails with `revision-not-found`. Call `snapshot.close()` in `finally` when finished; closing the store also releases its snapshots. Operations on a released snapshot fail with `closed`.

Each snapshot of a SQLite file holds a separate read-only WAL transaction. Keep snapshots short-lived: a long-running reader can delay checkpoint reclamation. In memory and in a Durable Object, garbage collection keeps the blocks that open snapshots read. An open snapshot is **not** a durable pin across restarts. `history()` and `diff()` hold their own read view until iteration finishes, the iterator is returned, or the store closes.

## Format documentation

Old databases fail with `unsupported-format`. No migration is provided; use a fresh path for v2.

- [`specs/storage/binary-format.md`](https://github.com/nazare-engineering/supergranular/blob/main/specs/storage/binary-format.md)
- [`specs/storage/algorithms.md`](https://github.com/nazare-engineering/supergranular/blob/main/specs/storage/algorithms.md)
- [`specs/storage/invariants.md`](https://github.com/nazare-engineering/supergranular/blob/main/specs/storage/invariants.md)
- [`conformance/storage/v2.json`](https://github.com/nazare-engineering/supergranular/blob/main/conformance/storage/v2.json)

## License

Apache-2.0
