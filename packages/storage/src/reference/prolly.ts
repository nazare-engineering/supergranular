import { bytesEqual, compareBytes, copyBytes } from "../bytes.js";
import { StorageException } from "../errors.js";
import type {
  Bytes,
  Entry,
  Hash,
  KeyRange,
  Mutation,
  Value,
} from "../types.js";
import {
  type ChildReference,
  decodeTreeNode,
  encodeInternal,
  encodeLeaf,
} from "./binary.js";
import { hashBlock } from "./hash.js";
import type { Block } from "./persistence.js";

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

  const level = leafChunks.map((chunkEntries) => {
    const block = makeBlock(encodeLeaf(chunkEntries));
    blocks.set(hex(block.hash), block);
    const last = chunkEntries[chunkEntries.length - 1];
    if (!last) throw new StorageException({ tag: "corruption" });
    return { hash: block.hash, maxKey: copyBytes(last.key) };
  });

  return finishTree(level, blocks);
}

function finishTree(
  leaves: ChildReference[],
  blocks: Map<string, Block>,
  existingInternals: ReadonlySet<string> = new Set(),
): BuiltTree {
  let level = leaves;
  if (level.length === 0) {
    const block = makeBlock(encodeLeaf([]));
    return { blocks: [block], root: block.hash };
  }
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
      const id = hex(block.hash);
      if (!existingInternals.has(id)) blocks.set(id, block);
      const last = children[children.length - 1];
      if (!last) throw new StorageException({ tag: "corruption" });
      return { hash: block.hash, maxKey: copyBytes(last.maxKey) };
    });
  }

  const root = level[0];
  if (!root) throw new StorageException({ tag: "corruption" });
  return { blocks: [...blocks.values()], root: copyBytes(root.hash) };
}

// Preserve v1 chunking: a full old leaf can be reused only when the new
// chunker is at a boundary and no mutation falls in its key interval.
export async function mutateTree(
  root: Hash,
  mutations: readonly Mutation[],
  read: ReadBlock,
): Promise<BuiltTree> {
  if (mutations.length === 0) return { root, blocks: [] };
  const edits = [
    ...new Map(mutations.map((m) => [hex(m.key), m])).values(),
  ].sort((a, b) => compareBytes(a.key, b.key));
  const rootNode = decodeTreeNode(await read(root));
  if (rootNode.tag === "leaf") {
    const entries: Entry[] = [];
    mergeLeaf(rootNode.entries, edits, (entry) => entries.push(entry));
    const rebuilt = buildTree(entries);
    return bytesEqual(root, rebuilt.root) ? { root, blocks: [] } : rebuilt;
  }

  // For sparse edits, try locking the existing partition boundaries in place.
  // A single failed boundary check discards the candidate, not any stored data.
  if (edits.length <= 32) {
    const blocks: Block[] = [];
    const next = await rewritePartition(
      root,
      rootNode,
      edits,
      true,
      read,
      blocks,
    );
    if (next) return { root: next, blocks };
  }

  const existingInternals = new Set<string>([hex(root)]);
  const oldLeaves: ChildReference[] = [];
  // In a canonical tree all leaves are at the same depth. Descend the first
  // branch to discover that depth, then only decode internal nodes here.
  async function index(ref: ChildReference, depth?: number): Promise<number> {
    if (depth === 0) {
      oldLeaves.push(ref);
      return 0;
    }
    const node = decodeTreeNode(await read(ref.hash));
    if (node.tag === "leaf") {
      if (depth !== undefined)
        throw new StorageException(
          { tag: "corruption" },
          "unexpected leaf depth",
        );
      oldLeaves.push(ref);
      return 0;
    }
    existingInternals.add(hex(ref.hash));
    let childDepth = depth === undefined ? undefined : depth - 1;
    for (const child of node.children)
      childDepth = await index(child, childDepth);
    if (childDepth === undefined)
      throw new StorageException({ tag: "corruption" });
    return childDepth + 1;
  }
  let depth: number | undefined;
  for (const child of rootNode.children) depth = await index(child, depth);

  const result = await rechunkLeaves(oldLeaves, edits, read, true);
  if (!result) throw new StorageException({ tag: "corruption" });
  return finishTree(result.leaves, result.blocks, existingInternals);
}

async function rechunkLeaves(
  oldLeaves: readonly ChildReference[],
  edits: readonly Mutation[],
  read: ReadBlock,
  allowPartial: boolean,
): Promise<
  { leaves: ChildReference[]; blocks: Map<string, Block> } | undefined
> {
  const oldHashes = new Set(oldLeaves.map((leaf) => hex(leaf.hash)));
  const leaves: ChildReference[] = [];
  const blocks = new Map<string, Block>();
  let pending: Entry[] = [];
  function flush() {
    const last = pending.at(-1);
    if (!last) return;
    const block = makeBlock(encodeLeaf(pending));
    const id = hex(block.hash);
    if (!oldHashes.has(id)) blocks.set(id, block);
    leaves.push({ hash: block.hash, maxKey: last.key });
    pending = [];
  }
  let position = 0;
  for (const [i, leaf] of oldLeaves.entries()) {
    const start = position;
    if (i === oldLeaves.length - 1) position = edits.length;
    else {
      while (position < edits.length) {
        const edit = edits[position];
        if (!edit || compareBytes(edit.key, leaf.maxKey) > 0) break;
        position++;
      }
    }
    if (start === position && pending.length === 0) {
      leaves.push(leaf);
      continue;
    }
    const node = decodeTreeNode(await read(leaf.hash));
    if (node.tag !== "leaf")
      throw new StorageException({ tag: "corruption" }, "expected leaf");
    mergeLeaf(node.entries, edits.slice(start, position), (entry) => {
      pending.push(entry);
      if (
        isBoundary(
          pending.length,
          LEAF_MINIMUM,
          LEAF_MAXIMUM,
          LEAF_MASK,
          entry.key,
        )
      )
        flush();
    });
  }
  if (pending.length && !allowPartial) return;
  flush();
  return { leaves, blocks };
}

async function rewritePartition(
  hash: Hash,
  node: ReturnType<typeof decodeTreeNode>,
  edits: readonly Mutation[],
  lastPartition: boolean,
  read: ReadBlock,
  blocks: Block[],
): Promise<Hash | undefined> {
  if (node.tag === "leaf") {
    const entries: Entry[] = [];
    mergeLeaf(node.entries, edits, (entry) => entries.push(entry));
    const last = entries.at(-1);
    const oldLast = node.entries.at(-1);
    if (!last || !oldLast || !bytesEqual(last.key, oldLast.key)) return;
    for (const [i, entry] of entries.entries()) {
      const boundary = isBoundary(
        i + 1,
        LEAF_MINIMUM,
        LEAF_MAXIMUM,
        LEAF_MASK,
        entry.key,
      );
      const end = i === entries.length - 1;
      if ((!end && boundary) || (end && !lastPartition && !boundary)) return;
    }
    if (
      entries.length === node.entries.length &&
      entries.every((entry, i) => {
        const old = node.entries[i];
        return (
          old &&
          bytesEqual(entry.key, old.key) &&
          bytesEqual(entry.value, old.value)
        );
      })
    )
      return hash;
    const block = makeBlock(encodeLeaf(entries));
    blocks.push(block);
    return block.hash;
  }

  const children = [...node.children];
  const blockStart = blocks.length;
  let position = 0;
  let changed = false;
  for (const [i, child] of node.children.entries()) {
    const start = position;
    while (position < edits.length) {
      const edit = edits[position];
      if (!edit || compareBytes(edit.key, child.maxKey) > 0) break;
      position++;
    }
    if (start === position) continue;
    const data = await read(child.hash);
    const childNode = decodeTreeNode(data);
    const next = await rewritePartition(
      child.hash,
      childNode,
      edits.slice(start, position),
      lastPartition && i === children.length - 1,
      read,
      blocks,
    );
    if (!next) {
      if (childNode.tag !== "leaf") return;
      const end = node.children.at(-1);
      if (!end || edits.some((edit) => compareBytes(edit.key, end.maxKey) > 0))
        return;
      const result = await rechunkLeaves(
        node.children,
        edits,
        (h) => (bytesEqual(h, child.hash) ? Promise.resolve(data) : read(h)),
        lastPartition,
      );
      const last = result?.leaves.at(-1);
      if (
        !result ||
        !last ||
        !bytesEqual(last.maxKey, end.maxKey) ||
        result.leaves.length < 2 ||
        !isSingleChunk(result.leaves, lastPartition)
      )
        return;
      const block = makeBlock(encodeInternal(result.leaves));
      blocks.length = blockStart;
      blocks.push(...result.blocks.values(), block);
      return block.hash;
    }
    if (!bytesEqual(next, child.hash)) {
      changed = true;
      children[i] = { ...child, hash: next };
    }
    if (position === edits.length) break;
  }
  if (position < edits.length) return;
  if (!changed) return hash;
  const block = makeBlock(encodeInternal(children));
  blocks.push(block);
  return block.hash;
}

function isSingleChunk(
  children: readonly ChildReference[],
  lastPartition: boolean,
): boolean {
  return children.every(({ maxKey }, i) => {
    const boundary = isBoundary(
      i + 1,
      INTERNAL_MINIMUM,
      INTERNAL_MAXIMUM,
      INTERNAL_MASK,
      maxKey,
    );
    return i === children.length - 1 ? lastPartition || boundary : !boundary;
  });
}

function mergeLeaf(
  entries: readonly Entry[],
  edits: readonly Mutation[],
  emit: (entry: Entry) => void,
): void {
  let i = 0;
  let j = 0;
  while (i < entries.length || j < edits.length) {
    const entry = entries[i];
    const edit = edits[j];
    const order = !entry ? 1 : !edit ? -1 : compareBytes(entry.key, edit.key);
    if (order < 0 && entry) {
      emit(entry);
      i++;
    } else if (edit) {
      if (edit.tag === "put") emit({ key: edit.key, value: edit.value });
      j++;
      if (order === 0) i++;
    }
  }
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

// Chunk boundaries depend only on keys. Replacing an existing value cannot
// change the shape, so rebuilding its search path gives the canonical root.
export async function replaceValue(
  root: Hash,
  key: Bytes,
  value: Bytes,
  read: ReadBlock,
): Promise<BuiltTree | undefined> {
  const node = decodeTreeNode(await read(root));
  if (node.tag === "leaf") {
    const i = binarySearch(node.entries, key);
    const existing = node.entries[i];
    if (!existing) return undefined;
    if (bytesEqual(existing.value, value)) return { root, blocks: [] };
    const entries = [...node.entries];
    entries[i] = { key, value };
    const block = makeBlock(encodeLeaf(entries));
    return { root: block.hash, blocks: [block] };
  }
  const i = node.children.findIndex((c) => compareBytes(key, c.maxKey) <= 0);
  const child = node.children[i];
  if (!child) return undefined;
  const sub = await replaceValue(child.hash, key, value, read);
  if (!sub) return undefined;
  if (sub.blocks.length === 0) return { root, blocks: [] };
  const children = [...node.children];
  children[i] = { ...child, hash: sub.root };
  const block = makeBlock(encodeInternal(children));
  return { root: block.hash, blocks: [...sub.blocks, block] };
}

export async function* scanTree(
  root: Hash,
  read: ReadBlock,
  range?: KeyRange,
  reverse = false,
  limit = Infinity,
): AsyncGenerator<Entry> {
  if (limit <= 0) return;
  let remaining = limit;
  async function* walk(h: Hash): AsyncGenerator<Entry> {
    const node = decodeTreeNode(await read(h));
    if (node.tag === "leaf") {
      for (let j = 0; j < node.entries.length; j++) {
        const e = node.entries[reverse ? node.entries.length - j - 1 : j];
        if (!e || !isInRange(e.key, range)) continue;
        remaining--;
        yield e;
        if (remaining === 0) return;
      }
    } else {
      for (let j = 0; j < node.children.length && remaining > 0; j++) {
        const i = reverse ? node.children.length - j - 1 : j;
        const c = node.children[i];
        if (!c) continue;
        const prev = node.children[i - 1];
        if (
          range?.upper &&
          prev &&
          compareBytes(prev.maxKey, range.upper.key) >= 0
        )
          continue;
        if (range?.lower) {
          const order = compareBytes(c.maxKey, range.lower.key);
          if (order < 0 || (order === 0 && !range.lower.inclusive)) continue;
        }
        yield* walk(c.hash);
      }
    }
  }
  yield* walk(root);
}

// Aligned partitions can be compared independently. For a split/merge,
// compare the complete mismatching partition so no change is dropped.
export async function* diffInputs(
  a: Hash,
  b: Hash,
  read: ReadBlock,
  range?: KeyRange,
): AsyncGenerator<readonly [Entry | undefined, Entry | undefined]> {
  async function* walk(
    x: Hash,
    y: Hash,
  ): AsyncGenerator<readonly [Entry | undefined, Entry | undefined]> {
    if (bytesEqual(x, y)) return;
    const l = decodeTreeNode(await read(x)),
      r = decodeTreeNode(await read(y));
    if (
      l.tag === "internal" &&
      r.tag === "internal" &&
      l.children.length === r.children.length &&
      l.children.every(
        (c, i) => r.children[i] && bytesEqual(c.maxKey, r.children[i].maxKey),
      )
    ) {
      for (const [i, c] of l.children.entries()) {
        const d = r.children[i];
        if (d) yield* walk(c.hash, d.hash);
      }
      return;
    }
    const scans = [scanTree(x, read, range), scanTree(y, read, range)] as const;
    try {
      let left = await scans[0].next();
      let right = await scans[1].next();
      while (!left.done || !right.done) {
        if (left.done) {
          yield [undefined, right.value];
          right = await scans[1].next();
        } else if (right.done) {
          yield [left.value, undefined];
          left = await scans[0].next();
        } else {
          const order = compareBytes(left.value.key, right.value.key);
          if (order <= 0) {
            yield [left.value, order === 0 ? right.value : undefined];
            left = await scans[0].next();
          } else yield [undefined, right.value];
          if (order >= 0) right = await scans[1].next();
        }
      }
    } finally {
      await scans[0].return(undefined);
      await scans[1].return(undefined);
    }
  }
  yield* walk(a, b);
}

export async function collectTreeHashes(
  root: Hash,
  readBlock: ReadBlock,
  onEntry?: (entry: Entry) => Promise<void> | undefined,
  reachable?: ReadonlyMap<string, Hash>,
): Promise<Hash[]> {
  const result: Hash[] = [];
  const seen = new Set<string>();
  const visitHash = async (hash: Hash): Promise<void> => {
    const id = hex(hash);
    if (seen.has(id) || reachable?.has(id)) return;
    seen.add(id);
    result.push(copyBytes(hash));
    const node = decodeTreeNode(await readBlock(hash));
    if (node.tag === "internal") {
      for (const child of node.children) await visitHash(child.hash);
    } else if (onEntry) {
      for (const entry of node.entries) {
        const pending = onEntry(entry);
        if (pending) await pending;
      }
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
    const boundary = isBoundary(
      current.length,
      minimum,
      maximum,
      mask,
      boundaryBytes(value),
    );
    if (boundary) {
      chunks.push(current);
      current = [];
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function isBoundary(
  length: number,
  minimum: number,
  maximum: number,
  mask: number,
  key: Bytes,
): boolean {
  return (
    length >= minimum && (length >= maximum || (fingerprint(key) & mask) === 0)
  );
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
