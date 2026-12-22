# @kbs/storage

Embedded, versioned byte-key/byte-value storage for KBS.

## v0.1 capabilities

- Binary keys and values
- Unsigned lexicographic key ordering
- Immutable revisions and historical snapshots
- Linear history and whole-head optimistic concurrency
- Ordered atomic mutations
- Range, reverse, limit, and prefix scans
- Net revision diffs
- Defensive byte-buffer ownership
- Typed storage exceptions
- Stable binary block format v1
- SHA-256 content addressing
- Deterministic content-defined Prolly Tree chunking
- Structural sharing between revisions
- In-memory persistence for tests
- SQLite persistence with WAL, full synchronous durability, foreign keys, and atomic publication
- Configurable revision retention and atomic mark/sweep garbage collection

## In-memory example

```typescript
import {
  createMemoryStorage,
  decodeUtf8,
  encodeKey,
  encodeUtf8,
} from "@kbs/storage";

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
import { openStorage } from "@kbs/storage";

const storage = await openStorage({ path: "./knowledge.sqlite" });
// Use the same Storage interface as the memory backend.
await storage.close();
```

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

Each file-backed SQLite snapshot holds a separate read-only WAL transaction. Keep snapshots short-lived: a long-running reader can delay checkpoint reclamation. In memory, readers keep references to immutable blocks; pruning swaps out the live block map. An open snapshot is **not** a durable pin across restarts. These guarantees apply to `Snapshot`, not to a separate `history()` or `diff()` traversal racing GC.

## Format documentation

- [`../../specs/storage/binary-format.md`](../../specs/storage/binary-format.md)
- [`../../specs/storage/algorithms.md`](../../specs/storage/algorithms.md)
- [`../../specs/storage/invariants.md`](../../specs/storage/invariants.md)
- [`../../conformance/storage/v1.json`](../../conformance/storage/v1.json)
