import { compareBytes } from "../bytes.js";
import { StorageException } from "../errors.js";
import type { Bytes, Entry, Hash, RevisionId } from "../types.js";
import { BLOCK_MAGIC as MAGIC } from "./format.js";

const LEAF = 1;
const INTERNAL = 2;
const REVISION = 3;
const ABSENT_LENGTH = 0xffff_ffff;
const MAX_U32 = 0xffff_ffff;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export interface LeafNode {
  readonly tag: "leaf";
  readonly entries: readonly Entry[];
}

export interface ChildReference {
  readonly maxKey: Bytes;
  readonly hash: Hash;
}

export interface InternalNode {
  readonly tag: "internal";
  readonly children: readonly ChildReference[];
}

export type TreeNode = LeafNode | InternalNode;

export interface RevisionRecord {
  readonly parent: RevisionId | null;
  readonly root: Hash;
  readonly timestamp: bigint;
  readonly sequence: bigint;
  readonly metadata?: Bytes;
}

export function encodeLeaf(entries: readonly Entry[]): Bytes {
  const size = entries.reduce(
    (n, { key, value }) => n + 8 + key.length + value.length,
    4,
  );
  const writer = new BinaryWriter(LEAF, size);
  writer.u32(entries.length);
  let previous: Bytes | undefined;
  for (const entry of entries) {
    if (previous && compareBytes(previous, entry.key) >= 0) {
      throw new StorageException(
        { tag: "invalid-input" },
        "leaf keys must be strictly ordered",
      );
    }
    writer.bytes(entry.key);
    writer.bytes(entry.value);
    previous = entry.key;
  }
  return writer.finish();
}

export function encodeInternal(children: readonly ChildReference[]): Bytes {
  if (children.length === 0) {
    throw new StorageException(
      { tag: "invalid-input" },
      "internal node must have children",
    );
  }
  const size = children.reduce(
    (n, { maxKey, hash }) => n + 4 + maxKey.length + hash.length,
    4,
  );
  const writer = new BinaryWriter(INTERNAL, size);
  writer.u32(children.length);
  let previous: Bytes | undefined;
  for (const child of children) {
    if (child.hash.length !== 32) {
      throw new StorageException(
        { tag: "invalid-input" },
        "block hashes must be 32 bytes",
      );
    }
    if (previous && compareBytes(previous, child.maxKey) >= 0) {
      throw new StorageException(
        { tag: "invalid-input" },
        "routing keys must be strictly ordered",
      );
    }
    writer.bytes(child.maxKey);
    writer.fixed(child.hash);
    previous = child.maxKey;
  }
  return writer.finish();
}

export function encodeRevision(record: RevisionRecord): Bytes {
  if (
    record.root.length !== 32 ||
    (record.parent && record.parent.length !== 32)
  ) {
    throw new StorageException(
      { tag: "invalid-input" },
      "revision hashes must be 32 bytes",
    );
  }
  const size =
    53 + (record.parent?.length ?? 0) + (record.metadata?.length ?? 0);
  const writer = new BinaryWriter(REVISION, size);
  writer.u8(record.parent ? 1 : 0);
  if (record.parent) writer.fixed(record.parent);
  writer.fixed(record.root);
  writer.u64(record.timestamp);
  writer.u64(record.sequence);
  if (record.metadata === undefined) writer.u32(ABSENT_LENGTH);
  else writer.bytes(record.metadata);
  return writer.finish();
}

export function decodeTreeNode(data: Bytes): TreeNode {
  const reader = new BinaryReader(data);
  const type = reader.header();
  if (type === LEAF) {
    const count = reader.u32();
    if (count > Math.floor(reader.remaining() / 8)) {
      throw corruption("invalid leaf entry count");
    }
    const entries = Array.from({ length: count }, () => ({
      key: reader.bytes(),
      value: reader.bytes(),
    }));
    reader.done();
    validateOrdered(entries.map(({ key }) => key));
    return { entries, tag: "leaf" };
  }
  if (type === INTERNAL) {
    const count = reader.u32();
    if (count > Math.floor(reader.remaining() / 36)) {
      throw corruption("invalid internal child count");
    }
    const children = Array.from({ length: count }, () => {
      const maxKey = reader.bytes();
      const hash = reader.fixed(32);
      return { hash, maxKey };
    });
    reader.done();
    if (children.length === 0) throw corruption("empty internal node");
    validateOrdered(children.map(({ maxKey }) => maxKey));
    return { children, tag: "internal" };
  }
  throw corruption("block is not a tree node");
}

export function decodeRevision(data: Bytes): RevisionRecord {
  const reader = new BinaryReader(data);
  if (reader.header() !== REVISION) throw corruption("block is not a revision");
  const parentFlag = reader.u8();
  if (parentFlag !== 0 && parentFlag !== 1)
    throw corruption("invalid parent flag");
  const parent = parentFlag === 1 ? reader.fixed(32) : null;
  const root = reader.fixed(32);
  const timestamp = reader.u64();
  const sequence = reader.u64();
  const metadataLength = reader.u32();
  const metadata =
    metadataLength === ABSENT_LENGTH ? undefined : reader.fixed(metadataLength);
  reader.done();
  return metadata === undefined
    ? { parent, root, sequence, timestamp }
    : { metadata, parent, root, sequence, timestamp };
}

export function blockType(data: Bytes): "leaf" | "internal" | "revision" {
  const reader = new BinaryReader(data);
  const type = reader.header();
  if (type === LEAF) return "leaf";
  if (type === INTERNAL) return "internal";
  if (type === REVISION) return "revision";
  throw new StorageException({ tag: "unsupported-format" });
}

class BinaryWriter {
  readonly #data: Uint8Array;
  readonly #view: DataView;
  #offset = MAGIC.length;

  constructor(type: number, size: number) {
    this.#data = new Uint8Array(MAGIC.length + 1 + size);
    this.#view = new DataView(this.#data.buffer);
    this.#data.set(MAGIC);
    this.u8(type);
  }

  u8(value: number): void {
    this.#view.setUint8(this.#offset++, value);
  }

  u32(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_U32) {
      throw new StorageException({ tag: "invalid-input" });
    }
    this.#view.setUint32(this.#offset, value, false);
    this.#offset += 4;
  }

  u64(value: bigint): void {
    if (value < 0n || value > MAX_U64) {
      throw new StorageException({ tag: "invalid-input" });
    }
    this.#view.setBigUint64(this.#offset, value, false);
    this.#offset += 8;
  }

  bytes(value: Bytes): void {
    this.u32(value.length);
    this.fixed(value);
  }

  fixed(value: Bytes): void {
    this.#data.set(value, this.#offset);
    this.#offset += value.length;
  }

  finish(): Bytes {
    return this.#data;
  }
}

class BinaryReader {
  readonly #data: Bytes;
  readonly #view: DataView;
  #offset = 0;

  constructor(data: Bytes) {
    this.#data = data;
    this.#view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  header(): number {
    const magic = this.fixed(MAGIC.length);
    for (let index = 0; index < MAGIC.length; index += 1) {
      if (magic[index] !== MAGIC[index]) {
        throw new StorageException({ tag: "unsupported-format" });
      }
    }
    return this.u8();
  }

  u8(): number {
    return this.#view.getUint8(this.#take(1));
  }

  u32(): number {
    return this.#view.getUint32(this.#take(4), false);
  }

  u64(): bigint {
    return this.#view.getBigUint64(this.#take(8), false);
  }

  bytes(): Bytes {
    return this.fixed(this.u32());
  }

  fixed(length: number): Bytes {
    // Internal decoded fields borrow the block; public reads copy at the boundary.
    const offset = this.#take(length);
    return this.#data.subarray(offset, offset + length);
  }

  #take(length: number): number {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      this.#offset + length > this.#data.length
    ) {
      throw corruption("truncated block");
    }
    const result = this.#offset;
    this.#offset += length;
    return result;
  }

  remaining(): number {
    return this.#data.length - this.#offset;
  }

  done(): void {
    if (this.#offset !== this.#data.length)
      throw corruption("trailing block data");
  }
}

function validateOrdered(keys: readonly Bytes[]): void {
  for (let index = 1; index < keys.length; index += 1) {
    const previous = keys[index - 1];
    const current = keys[index];
    if (!previous || !current || compareBytes(previous, current) >= 0) {
      throw corruption("keys are not strictly ordered");
    }
  }
}

function corruption(message: string): StorageException {
  return new StorageException({ tag: "corruption" }, message);
}
