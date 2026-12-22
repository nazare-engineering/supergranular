# KBS/storage algorithms v1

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

The v1 implementation rebuilds from the logical ordered state on commit. Content-defined boundaries preserve structural sharing, but future implementations may apply mutations incrementally while producing identical roots.

## Diff

Equal roots produce an empty diff without reading tree contents. Unequal roots are scanned and merge-compared in key order. Future implementations may skip aligned equal subtrees more aggressively without changing results.

## Garbage collection

GC marks retained revision blocks and all tree blocks reachable from them, then atomically sweeps unmarked blocks if named roots have not changed. If roots change, marking retries.

`keepLatest` retains the newest N revisions from head. Explicit `retain` IDs keep those revision records and trees. Parent revisions outside retention may be absent; history stops at that boundary.
