# Supergranular/storage algorithms v2

## Prolly tree construction

Logical entries are sorted using unsigned lexicographic byte ordering.

Leaf chunks:

- Minimum: 16 entries
- Maximum: 64 entries
- Boundary fingerprint: FNV-1a 32-bit over the current key
- Natural boundary: `(fingerprint & 0x1f) == 0`

Internal chunks:

- Minimum: 8 children
- Maximum: 32 children
- Boundary fingerprint: FNV-1a 32-bit over the child maximum key
- Natural boundary: `(fingerprint & 0x0f) == 0`

The final partial chunk is always emitted. Empty state is one empty leaf. Nodes are immutable content-addressed blocks; rebuilding a state reuses blocks whose canonical bytes remain unchanged.

## Incremental commits

Replacing one existing value rewrites only its leaf and ancestors, because values do not affect chunk boundaries. A byte-identical replacement or empty mutation batch reuses the root; a successful commit still creates a revision.

The Blood engine sorts edits and keeps the last mutation per key. It routes edits into children using their old maximum keys. The final child receives any append. Each depth has one chunker. When no partial chunk is open at or below a child and there are no edits for it, its reference can pass directly to the parent. Otherwise the engine descends and feeds complete chunks to the level above. A shifted boundary may carry across multiple old parents. Once boundaries align, untouched subtrees can be reused again.

At the end the engine flushes partial chunks from the bottom up, collapses redundant root levels and builds any new levels needed for growth. The TypeScript full builder is the canonical reference. Incremental commits must produce the same root bytes. Local edits typically touch a path per affected leaf. Adversarial boundary shifts can still require traversing the entire tree.

## Transactions

Node begins a deferred SQLite transaction. The first read fixes the snapshot and the first write acquires the writer lock. If the upgrade fails with SQLITE_BUSY or SQLITE_BUSY_SNAPSHOT, the adapter rolls back and retries once with BEGIN IMMEDIATE. Replaying a commit rechecks its expected head. Replaying GC rebuilds the live set. A Durable Object runs the operation in transactionSync. Native Blood storage uses its own transaction wrapper.

## Scans and transfer

The TypeScript adapter requests approximately 64 KiB of entries per page. A single entry may exceed the target. The continuation holds pending subtree hashes in traversal order and a position for a partially consumed leaf. Both directions use the same range pruning. Closing the iterator discards its continuation. The snapshot stays open until closed by its owner.

The WASM host copies oversized outputs through a synchronous callback while Blood still owns the result. Results that fit the supplied buffer use that buffer. The host decodes revision transport records separately from the persisted revision format.

## External payloads

Format v2 stores values of 64 KiB or more in content-addressed blocks. Publication includes payloads atomically. The existence check stops at the matching leaf. Reads and GC still verify referenced payloads.

## History and diff

The Node file adapter holds a read-only WAL view during iteration. In memory and on a Durable Object, active diffs pin both trees. History reads 64 revisions per page. If GC runs on a single connection during history iteration, the host first copies the remaining history for each active iterator. That exceptional path uses memory proportional to the remaining revision records. A new iterator cannot open a pruned revision.

Equal roots yield no changes without reading tree contents. Two depth-first cursors merge entries in key order. When both cursors point to the same unopened subtree, they skip it by hash. Unequal partitions can require inspecting all entries. The TypeScript adapter requests about 64 KiB of changes at a time and resumes strictly after the last key. Each page can exceed the target by one change. Native methods returning vectors still materialize their results.

## Garbage collection

GC marks retained revisions and reachable tree and payload blocks. Shared tree and payload blocks are visited at most once per mark attempt. The store enumerates hashes in ordered pages of up to 2,048. A wholly unreachable page is deleted by its hash interval. Mixed pages contribute individual hashes to batches of up to 10,000. Each delete checks the affected row count. The transaction covers marking and sweeping.

`keepLatest` retains the newest N revisions from head. Explicit `retain` IDs keep those revision records and trees. Parent revisions outside retention may be absent; history stops at that boundary.
