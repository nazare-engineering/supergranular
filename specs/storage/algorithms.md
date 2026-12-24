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

For inserts, deletes, and mixed batches, the engine keeps the last mutation per key and sorts those mutations by key. For up to 32 distinct edited keys it first tries rewriting only affected paths: every edited leaf must preserve its maximum key and remain a single canonical chunk. The final leaf may be partial. If an edited leaf changes boundaries, the engine tries rechunking within its immediate parent. It skips unaffected leaf blocks and accepts the result only if the parent still has the same maximum key and remains one canonical chunk. If that fails, it discards the tentative blocks and falls back to indexing leaf references and merging mutations into affected leaves in order. An untouched leaf is reused when the chunker is at a boundary. Otherwise, the engine continues rechunking until it reaches another old leaf boundary with no pending entries. Appends are merged into the final leaf, which may have been a partial chunk.

The internal levels are rebuilt from the resulting leaf references, and only new blocks are passed to publication. This avoids reading all values on sparse writes, but still visits the internal index; a shift in chunk boundaries can require scanning many leaves before boundaries realign. The full builder remains the canonical reference: incremental commits must produce exactly the same root bytes.

A commit reads its base revision and tree through one stable view. File-backed SQLite uses a separate read-only WAL transaction. The view closes before publication, which still checks the live head atomically. If another writer advanced the head and GC pruned the base during preparation, the commit reports `conflict`. Private SQLite `:memory:` databases lack a second reader connection and use a copied view instead.

## Scans

A range-aware cursor streams entries one leaf at a time, in ascending or descending order. It prunes irrelevant child ranges and stops when the limit is reached or the consumer closes the iterator. The snapshot remains open until the caller closes it. Mutation fallback still indexes all leaf references.

## External payloads

Format v2 stores values of 64 KiB or more in content-addressed blocks and leaves references in the tree. Publication includes payloads atomically, and GC follows references from retained leaves. `node benchmarks/storage/geo-ops.mjs 5` measures v2 on fresh SQLite databases.

## Diff

History and diff hold one stable read view from first iteration until completion, iterator return, or store close. A running iterator sees revisions and payloads even after another connection prunes them. A new iterator cannot open a pruned revision.

Equal roots produce an empty diff without reading tree contents. Aligned child partitions skip equal subtrees by hash. If partition boundaries differ, that partition falls back to merging two streaming range scans in key order.

## Garbage collection

GC marks retained revision blocks and all tree blocks reachable from them, then atomically sweeps unmarked blocks if named roots have not changed. If roots change, marking retries. Shared tree and payload blocks are visited at most once per mark attempt.

`keepLatest` retains the newest N revisions from head. Explicit `retain` IDs keep those revision records and trees. Parent revisions outside retention may be absent; history stops at that boundary.
