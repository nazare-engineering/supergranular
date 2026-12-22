import { decodeTreeNode, encodeInternal, encodeLeaf } from "./binary.js";
import { compareBytes, copyBytes } from "./bytes.js";
import { StorageException } from "./errors.js";
import { hashBlock } from "./hash.js";
import type { Block } from "./persistence.js";
import type { Bytes, Entry, Hash, KeyRange, Value } from "./types.js";

const LEAF_MINIMUM = 16;
const LEAF_MAXIMUM = 64;
const LEAF_MASK = 0x1f;
const INTERNAL_MINIMUM = 8;
const INTERNAL_MAXIMUM = 32;
const INTERNAL_MASK = 0x0f;

export interface BuiltTree {
  readonly root: Hash;
  readonly blocks: readonly Block[];
}

export type ReadBlock = (hash: Hash) => Promise<Bytes>;

export function buildTree(entries: readonly Entry[]): BuiltTree {
  validateEntries(entries);
  const blocks = new Map<string, Block>();
  const leafChunks = chunk(
    entries,
    LEAF_MINIMUM,
    LEAF_MAXIMUM,
    LEAF_MASK,
    ({ key }) => key,
  );

  if (leafChunks.length === 0) {
    const block = makeBlock(encodeLeaf([]));
    return { blocks: [block], root: block.hash };
  }

  let level = leafChunks.map((chunkEntries) => {
    const block = makeBlock(encodeLeaf(chunkEntries));
    blocks.set(hex(block.hash), block);
    const last = chunkEntries[chunkEntries.length - 1];
    if (!last) throw new StorageException({ tag: "corruption" });
    return { hash: block.hash, maxKey: copyBytes(last.key) };
  });

  while (level.length > 1) {
    const chunks = chunk(
      level,
      INTERNAL_MINIMUM,
      INTERNAL_MAXIMUM,
      INTERNAL_MASK,
      ({ maxKey }) => maxKey,
    );
    level = chunks.map((children) => {
      const block = makeBlock(encodeInternal(children));
      blocks.set(hex(block.hash), block);
      const last = children[children.length - 1];
      if (!last) throw new StorageException({ tag: "corruption" });
      return { hash: block.hash, maxKey: copyBytes(last.maxKey) };
    });
  }

  const root = level[0];
  if (!root) throw new StorageException({ tag: "corruption" });
  return { blocks: [...blocks.values()], root: copyBytes(root.hash) };
}

export async function treeGet(
  root: Hash,
  key: Bytes,
  readBlock: ReadBlock,
): Promise<Value | undefined> {
  let current = root;
  while (true) {
    const node = decodeTreeNode(await readBlock(current));
    if (node.tag === "leaf") {
      const index = binarySearch(node.entries, key);
      return index >= 0
        ? copyBytes(node.entries[index]?.value ?? new Uint8Array())
        : undefined;
    }
    const child = node.children.find(
      ({ maxKey }) => compareBytes(key, maxKey) <= 0,
    );
    if (!child) return undefined;
    current = child.hash;
  }
}

export async function treeEntries(
  root: Hash,
  readBlock: ReadBlock,
  range?: KeyRange,
): Promise<Entry[]> {
  const result: Entry[] = [];
  await visit(root, readBlock, (entry) => {
    if (isInRange(entry.key, range)) {
      result.push({ key: copyBytes(entry.key), value: copyBytes(entry.value) });
    }
  });
  return result;
}

export async function collectTreeHashes(
  root: Hash,
  readBlock: ReadBlock,
): Promise<Hash[]> {
  const result: Hash[] = [];
  const seen = new Set<string>();
  const visitHash = async (hash: Hash): Promise<void> => {
    const id = hex(hash);
    if (seen.has(id)) return;
    seen.add(id);
    result.push(copyBytes(hash));
    const node = decodeTreeNode(await readBlock(hash));
    if (node.tag === "internal") {
      for (const child of node.children) await visitHash(child.hash);
    }
  };
  await visitHash(root);
  return result;
}

async function visit(
  hash: Hash,
  readBlock: ReadBlock,
  accept: (entry: Entry) => void,
): Promise<void> {
  const node = decodeTreeNode(await readBlock(hash));
  if (node.tag === "leaf") {
    for (const entry of node.entries) accept(entry);
    return;
  }
  for (const child of node.children) await visit(child.hash, readBlock, accept);
}

function chunk<T>(
  values: readonly T[],
  minimum: number,
  maximum: number,
  mask: number,
  boundaryBytes: (value: T) => Bytes,
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  for (const value of values) {
    current.push(value);
    const boundary =
      current.length >= minimum &&
      ((fingerprint(boundaryBytes(value)) & mask) === 0 ||
        current.length >= maximum);
    if (boundary) {
      chunks.push(current);
      current = [];
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function fingerprint(value: Bytes): number {
  let hash = 0x811c_9dc5;
  for (const byte of value) {
    hash ^= byte;
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  return hash;
}

function makeBlock(data: Bytes): Block {
  return { data, hash: hashBlock(data) };
}

function validateEntries(entries: readonly Entry[]): void {
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1];
    const current = entries[index];
    if (!previous || !current || compareBytes(previous.key, current.key) >= 0) {
      throw new StorageException(
        { tag: "invalid-input" },
        "tree entries must be strictly ordered",
      );
    }
  }
}

function binarySearch(entries: readonly Entry[], key: Bytes): number {
  let lower = 0;
  let upper = entries.length - 1;
  while (lower <= upper) {
    const middle = (lower + upper) >>> 1;
    const entry = entries[middle];
    if (!entry) return -1;
    const order = compareBytes(entry.key, key);
    if (order === 0) return middle;
    if (order < 0) lower = middle + 1;
    else upper = middle - 1;
  }
  return -1;
}

function isInRange(key: Bytes, range?: KeyRange): boolean {
  if (!range) return true;
  if (range.lower) {
    const order = compareBytes(key, range.lower.key);
    if (order < 0 || (order === 0 && !range.lower.inclusive)) return false;
  }
  if (range.upper) {
    const order = compareBytes(key, range.upper.key);
    if (order > 0 || (order === 0 && !range.upper.inclusive)) return false;
  }
  return true;
}

function hex(value: Bytes): string {
  let result = "";
  for (const byte of value) result += byte.toString(16).padStart(2, "0");
  return result;
}
