# Supergranular/storage binary format v2

SQLite stores format marker `02` in `storage_metadata` under `format-version`. Older and experimental markers are rejected. No migration is provided; use a fresh database.

All integers are unsigned big-endian. Hashes are 32-byte SHA-256 values. Every block hash is:

```text
SHA-256(UTF8("supergranular/storage/block/v2\0") || block_data)
```

Every block starts with:

```text
4 bytes  magic: 53 47 52 02 ("SGR" + format version 2)
1 byte   block type
```

Byte strings use `u32 length || bytes`. A length of `0xffffffff` is reserved for absent optional revision metadata.

## Leaf block (`type = 1`)

```text
u32 entry_count
repeat entry_count:
  bytes key
  bytes encoded_value
```

Values smaller than 65,536 bytes encode as `00 || value`. Values of 65,536 bytes or more encode as `01 || payload_hash` (33 bytes total). Empty values encode as one byte `00`.

Keys are strictly increasing by unsigned lexicographic byte order.

## Internal block (`type = 2`)

```text
u32 child_count
repeat child_count:
  bytes max_key
  hash child
```

`max_key` is the inclusive maximum key reachable through the child. Routing keys are strictly increasing.

## Revision block (`type = 3`)

```text
u8 parent_present
[parent hash when parent_present = 1]
hash state_root
u64 timestamp
u64 sequence
u32 metadata_length_or_ffffffff
[metadata bytes]
```

Revision identity is the revision block hash. `sequence` starts at zero for genesis and increments by one per successful linear commit.

## Payload block (`type = 4`)

After the common header, the remainder is the raw value, at least 65,536 bytes long. Its hash is calculated exactly as for other blocks. Publication is atomic with the referencing tree and revision. GC follows references from retained leaves.

Portable vectors: `conformance/storage/v2.json`. `hashDomainHex` includes the final NUL byte. The old v1 vectors are archival only.
