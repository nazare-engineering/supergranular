# KBS/storage binary format v1

Status: stable for format version `1`.

All integers are unsigned big-endian. Hashes are 32-byte SHA-256 values. Every block hash is:

```text
SHA-256(UTF8("KBS/storage/block/v1\\0") || block_data)
```

Every block starts with:

```text
4 bytes  magic: 4b 42 53 01 ("KBS" + format version 1)
1 byte   block type
```

Byte strings use `u32 length || bytes`. A length of `0xffffffff` is reserved for absent optional revision metadata.

## Leaf block (`type = 1`)

```text
u32 entry_count
repeat entry_count:
  bytes key
  bytes value
```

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

Portable vectors live in `conformance/storage/v1.json`. Any incompatible encoding change requires a new format version and migration path.
