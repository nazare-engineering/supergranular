# Supergranular/storage invariants v1

- Head always references a present, hash-valid revision block.
- Every retained revision references a present, hash-valid tree root.
- Every retained tree reference resolves to a hash-valid immutable block.
- Existing block bytes cannot change for a hash.
- SQLite publishes blocks and head in one write transaction.
- Commits publish only when head equals the expected revision.
- Keys inside leaves and routing keys inside internal nodes are strictly ordered.
- Public byte buffers never alias stored buffers.
- Successful no-op commits create a distinct revision.
- GC never removes blocks reachable from roots observed in its successful sweep transaction.
- Unsupported physical format versions fail explicitly.
