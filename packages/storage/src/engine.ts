import {
  decodeRevision,
  encodeRevision,
  type RevisionRecord,
} from "./binary.js";
import { bytesEqual, bytesToHex, compareBytes, copyBytes } from "./bytes.js";
import { StorageException } from "./errors.js";
import { hashBlock } from "./hash.js";
import type { Block, GarbageCollectingPersistence } from "./persistence.js";
import {
  buildTree,
  collectTreeHashes,
  treeEntries,
  treeGet,
} from "./prolly.js";
import type {
  Bytes,
  Change,
  CommitOutcome,
  CommitRequest,
  Entry,
  GarbageCollectionOptions,
  GarbageCollectionResult,
  Hash,
  Key,
  KeyRange,
  Mutation,
  RevisionId,
  RevisionInfo,
  ScanOptions,
  Snapshot,
  Storage,
  Value,
} from "./types.js";

const HEAD_ROOT = "head";
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export interface StorageEngineOptions {
  readonly clock?: () => bigint;
}

export async function createStorageEngine(
  persistence: GarbageCollectingPersistence,
  options: StorageEngineOptions = {},
): Promise<Storage> {
  const engine = new StorageEngine(
    persistence,
    options.clock ?? (() => BigInt(Date.now())),
  );
  await engine.initialize();
  return engine;
}

class StorageEngine implements Storage {
  readonly #persistence: GarbageCollectingPersistence;
  readonly #clock: () => bigint;
  #closed = false;

  constructor(persistence: GarbageCollectingPersistence, clock: () => bigint) {
    this.#persistence = persistence;
    this.#clock = clock;
  }

  async initialize(): Promise<void> {
    this.#assertOpen();
    const existing = await this.#persistence.readRoot(HEAD_ROOT);
    if (existing) {
      await this.#readRevision(existing);
      return;
    }

    const tree = buildTree([]);
    const revision: RevisionRecord = {
      parent: null,
      root: tree.root,
      sequence: 0n,
      timestamp: this.#readTimestamp(),
    };
    const revisionBlock = makeBlock(encodeRevision(revision));
    const published = await this.#persistence.publish({
      blocks: [...tree.blocks, revisionBlock],
      expected: null,
      next: revisionBlock.hash,
      rootName: HEAD_ROOT,
    });
    if (!published) {
      const head = await this.#requireHead();
      await this.#readRevision(head);
    }
  }

  async head(): Promise<RevisionId> {
    this.#assertOpen();
    return this.#requireHead();
  }

  async snapshot(revision?: RevisionId): Promise<Snapshot> {
    this.#assertOpen();
    const id = revision ? requireBytes(revision) : await this.#requireHead();
    const record = await this.#readRevision(id);
    return new EngineSnapshot(this, id, record.root);
  }

  async commit(request: CommitRequest): Promise<CommitOutcome> {
    this.#assertOpen();
    if (!request || !Array.isArray(request.mutations)) {
      throw new StorageException({ tag: "invalid-input" });
    }
    const expected = requireBytes(request.expected);
    const mutations = request.mutations.map(copyMutation);
    const metadata =
      request.metadata === undefined
        ? undefined
        : requireBytes(request.metadata);
    const head = await this.#requireHead();
    if (!bytesEqual(expected, head)) {
      return { head, tag: "conflict" };
    }

    const current = await this.#readRevision(head);
    const entries = await treeEntries(current.root, (hash) =>
      this.#readTreeBlock(hash),
    );
    const state = new Map(
      entries.map((entry) => [bytesToHex(entry.key), entry]),
    );
    for (const mutation of mutations) applyMutation(state, mutation);
    const nextEntries = [...state.values()].sort((left, right) =>
      compareBytes(left.key, right.key),
    );
    const tree = buildTree(nextEntries);
    const revision: RevisionRecord = {
      ...(metadata === undefined ? {} : { metadata }),
      parent: head,
      root: tree.root,
      sequence: current.sequence + 1n,
      timestamp: this.#readTimestamp(),
    };
    const revisionBlock = makeBlock(encodeRevision(revision));
    const published = await this.#persistence.publish({
      blocks: deduplicateBlocks([...tree.blocks, revisionBlock]),
      expected: head,
      next: revisionBlock.hash,
      rootName: HEAD_ROOT,
    });

    if (!published) {
      return { head: await this.#requireHead(), tag: "conflict" };
    }
    return { revision: copyBytes(revisionBlock.hash), tag: "committed" };
  }

  async revision(id: RevisionId): Promise<RevisionInfo> {
    this.#assertOpen();
    const revisionId = requireBytes(id);
    return revisionInfo(revisionId, await this.#readRevision(revisionId));
  }

  history(from?: RevisionId): AsyncIterable<RevisionInfo> {
    this.#assertOpen();
    const start = from ? requireBytes(from) : undefined;
    return this.#iterateHistory(start);
  }

  diff(
    from: RevisionId,
    to: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change> {
    this.#assertOpen();
    const fromId = requireBytes(from);
    const toId = requireBytes(to);
    const normalizedRange = range ? normalizeRange(range) : undefined;
    return this.#iterateDiff(fromId, toId, normalizedRange);
  }

  async collectGarbage(
    options: GarbageCollectionOptions = {},
  ): Promise<GarbageCollectionResult> {
    this.#assertOpen();
    const keepLatest = options.keepLatest ?? Number.POSITIVE_INFINITY;
    if (
      keepLatest !== Number.POSITIVE_INFINITY &&
      (!Number.isSafeInteger(keepLatest) || keepLatest < 1)
    ) {
      throw new StorageException({ tag: "invalid-input" });
    }
    const retained = (options.retain ?? []).map(requireBytes);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const roots = await this.#persistence.listRoots();
      const allBlocks = await this.#persistence.listBlocks();
      const reachable = new Map<string, Hash>();
      const retainedRevisions = new Set<string>();

      for (const root of roots) {
        const limit =
          root.name === HEAD_ROOT ? keepLatest : Number.POSITIVE_INFINITY;
        await this.#markRevisionChain(
          root.hash,
          limit,
          reachable,
          retainedRevisions,
        );
      }
      for (const revisionId of retained) {
        await this.#markRevision(revisionId, reachable, retainedRevisions);
      }

      const deletedBlocks = await this.#persistence.sweepUnreachable(
        [...reachable.values()],
        roots,
      );
      if (deletedBlocks === null) continue;

      return {
        deletedBlocks,
        retainedBlocks: reachable.size,
        retainedRevisions: retainedRevisions.size,
        scannedBlocks: allBlocks.length,
      };
    }
    throw new StorageException(
      {
        tag: "io",
        message: "roots changed repeatedly during garbage collection",
      },
      "roots changed repeatedly during garbage collection",
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#persistence.close();
  }

  assertOpen(): void {
    this.#assertOpen();
  }

  async readValue(root: Hash, key: Key): Promise<Value | undefined> {
    this.#assertOpen();
    return treeGet(root, requireBytes(key), (hash) =>
      this.#readTreeBlock(hash),
    );
  }

  async readEntries(root: Hash, options?: ScanOptions): Promise<Entry[]> {
    this.#assertOpen();
    const normalized = normalizeScanOptions(options);
    let entries = await treeEntries(
      root,
      (hash) => this.#readTreeBlock(hash),
      normalized.range,
    );
    if (normalized.reverse) entries = entries.reverse();
    if (normalized.limit !== undefined)
      entries = entries.slice(0, normalized.limit);
    return entries;
  }

  async *#iterateHistory(from?: RevisionId): AsyncIterable<RevisionInfo> {
    let current: RevisionId | null = from ?? (await this.#requireHead());
    let first = true;
    while (current) {
      this.#assertOpen();
      const record: RevisionRecord | undefined = first
        ? await this.#readRevision(current)
        : await this.#readRevisionOptional(current);
      if (!record) return;
      yield revisionInfo(current, record);
      current = record.parent;
      first = false;
    }
  }

  async *#iterateDiff(
    fromId: RevisionId,
    toId: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change> {
    const from = await this.#readRevision(fromId);
    const to = await this.#readRevision(toId);
    if (bytesEqual(from.root, to.root)) return;
    const beforeEntries = await treeEntries(
      from.root,
      (hash) => this.#readTreeBlock(hash),
      range,
    );
    const afterEntries = await treeEntries(
      to.root,
      (hash) => this.#readTreeBlock(hash),
      range,
    );
    let beforeIndex = 0;
    let afterIndex = 0;

    while (
      beforeIndex < beforeEntries.length ||
      afterIndex < afterEntries.length
    ) {
      this.#assertOpen();
      const before = beforeEntries[beforeIndex];
      const after = afterEntries[afterIndex];
      if (!before && after) {
        yield added(after);
        afterIndex += 1;
      } else if (before && !after) {
        yield deleted(before);
        beforeIndex += 1;
      } else if (before && after) {
        const order = compareBytes(before.key, after.key);
        if (order < 0) {
          yield deleted(before);
          beforeIndex += 1;
        } else if (order > 0) {
          yield added(after);
          afterIndex += 1;
        } else {
          if (!bytesEqual(before.value, after.value)) {
            yield {
              after: copyBytes(after.value),
              before: copyBytes(before.value),
              key: copyBytes(before.key),
              tag: "modified",
            };
          }
          beforeIndex += 1;
          afterIndex += 1;
        }
      }
    }
  }

  async #markRevisionChain(
    start: RevisionId,
    limit: number,
    reachable: Map<string, Hash>,
    retainedRevisions: Set<string>,
  ): Promise<void> {
    let current: RevisionId | null = start;
    let count = 0;
    while (current && count < limit) {
      const record = await this.#markRevision(
        current,
        reachable,
        retainedRevisions,
      );
      current = record.parent;
      count += 1;
    }
  }

  async #markRevision(
    id: RevisionId,
    reachable: Map<string, Hash>,
    retainedRevisions: Set<string>,
  ): Promise<RevisionRecord> {
    const record = await this.#readRevision(id);
    const revisionKey = bytesToHex(id);
    reachable.set(revisionKey, copyBytes(id));
    retainedRevisions.add(revisionKey);
    const treeHashes = await collectTreeHashes(record.root, (hash) =>
      this.#readTreeBlock(hash),
    );
    for (const hash of treeHashes) reachable.set(bytesToHex(hash), hash);
    return record;
  }

  async #requireHead(): Promise<RevisionId> {
    const head = await this.#persistence.readRoot(HEAD_ROOT);
    if (!head)
      throw new StorageException({ tag: "corruption" }, "head root is missing");
    return copyBytes(head);
  }

  async #readRevision(id: RevisionId): Promise<RevisionRecord> {
    const record = await this.#readRevisionOptional(id);
    if (!record) throw new StorageException({ tag: "revision-not-found" });
    return record;
  }

  async #readRevisionOptional(
    id: RevisionId,
  ): Promise<RevisionRecord | undefined> {
    const data = await this.#readRawBlockOptional(id);
    if (!data) return undefined;
    return decodeRevision(data);
  }

  async #readTreeBlock(hash: Hash): Promise<Bytes> {
    const data = await this.#readRawBlockOptional(hash);
    if (!data)
      throw new StorageException(
        { tag: "corruption" },
        "tree block is missing",
      );
    return data;
  }

  async #readRawBlockOptional(hash: Hash): Promise<Bytes | undefined> {
    const [data] = await this.#persistence.readBlocks([hash]);
    if (!data) return undefined;
    if (!bytesEqual(hashBlock(data), hash)) {
      throw new StorageException({ tag: "corruption" }, "block hash mismatch");
    }
    return copyBytes(data);
  }

  #readTimestamp(): bigint {
    const timestamp = this.#clock();
    if (timestamp < 0n || timestamp > MAX_U64) {
      throw new StorageException(
        { tag: "invalid-input" },
        "clock must return an unsigned 64-bit bigint",
      );
    }
    return timestamp;
  }

  #assertOpen(): void {
    if (this.#closed) throw new StorageException({ tag: "closed" });
  }
}

class EngineSnapshot implements Snapshot {
  readonly revision: RevisionId;
  readonly #engine: StorageEngine;
  readonly #root: Hash;

  constructor(engine: StorageEngine, revision: RevisionId, root: Hash) {
    this.#engine = engine;
    this.revision = copyBytes(revision);
    this.#root = copyBytes(root);
  }

  async get(key: Key): Promise<Value | undefined> {
    return this.#engine.readValue(this.#root, key);
  }

  async has(key: Key): Promise<boolean> {
    return (await this.get(key)) !== undefined;
  }

  scan(options?: ScanOptions): AsyncIterable<Entry> {
    this.#engine.assertOpen();
    const normalized = normalizeScanOptions(options);
    const entries = this.#engine.readEntries(this.#root, normalized);
    return iterateEntries(this.#engine, entries);
  }
}

async function* iterateEntries(
  engine: StorageEngine,
  entries: Promise<readonly Entry[]>,
): AsyncIterable<Entry> {
  for (const entry of await entries) {
    engine.assertOpen();
    yield { key: copyBytes(entry.key), value: copyBytes(entry.value) };
  }
}

function revisionInfo(id: RevisionId, record: RevisionRecord): RevisionInfo {
  return record.metadata === undefined
    ? {
        id: copyBytes(id),
        parent: record.parent ? copyBytes(record.parent) : null,
        root: copyBytes(record.root),
        timestamp: record.timestamp,
      }
    : {
        id: copyBytes(id),
        metadata: copyBytes(record.metadata),
        parent: record.parent ? copyBytes(record.parent) : null,
        root: copyBytes(record.root),
        timestamp: record.timestamp,
      };
}

function requireBytes(value: Bytes): Bytes {
  if (!(value instanceof Uint8Array)) {
    throw new StorageException({ tag: "invalid-input" });
  }
  return copyBytes(value);
}

function copyMutation(mutation: Mutation): Mutation {
  if (mutation.tag === "put") {
    return {
      key: requireBytes(mutation.key),
      tag: "put",
      value: requireBytes(mutation.value),
    };
  }
  if (mutation.tag === "delete") {
    return { key: requireBytes(mutation.key), tag: "delete" };
  }
  throw new StorageException({ tag: "invalid-input" });
}

function applyMutation(state: Map<string, Entry>, mutation: Mutation): void {
  const id = bytesToHex(mutation.key);
  if (mutation.tag === "delete") state.delete(id);
  else {
    state.set(id, {
      key: copyBytes(mutation.key),
      value: copyBytes(mutation.value),
    });
  }
}

function normalizeScanOptions(options?: ScanOptions): {
  readonly range?: KeyRange;
  readonly reverse: boolean;
  readonly limit?: number;
} {
  if (options?.reverse !== undefined && typeof options.reverse !== "boolean") {
    throw new StorageException({ tag: "invalid-input" });
  }
  const limit = options?.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new StorageException({ tag: "invalid-input" });
  }
  const range = options?.range ? normalizeRange(options.range) : undefined;
  return {
    ...(range ? { range } : {}),
    reverse: options?.reverse ?? false,
    ...(limit === undefined ? {} : { limit }),
  };
}

function normalizeRange(range: KeyRange): KeyRange {
  if (
    (range.lower && typeof range.lower.inclusive !== "boolean") ||
    (range.upper && typeof range.upper.inclusive !== "boolean")
  ) {
    throw new StorageException({ tag: "invalid-input" });
  }
  const lower = range.lower
    ? { inclusive: range.lower.inclusive, key: requireBytes(range.lower.key) }
    : undefined;
  const upper = range.upper
    ? { inclusive: range.upper.inclusive, key: requireBytes(range.upper.key) }
    : undefined;
  if (lower && upper && compareBytes(lower.key, upper.key) > 0) {
    throw new StorageException({ tag: "invalid-range" });
  }
  return {
    ...(lower ? { lower } : {}),
    ...(upper ? { upper } : {}),
  };
}

function makeBlock(data: Bytes): Block {
  return { data, hash: hashBlock(data) };
}

function deduplicateBlocks(blocks: readonly Block[]): Block[] {
  const result = new Map<string, Block>();
  for (const block of blocks) result.set(bytesToHex(block.hash), block);
  return [...result.values()];
}

function added(entry: Entry): Change {
  return {
    after: copyBytes(entry.value),
    key: copyBytes(entry.key),
    tag: "added",
  };
}

function deleted(entry: Entry): Change {
  return {
    before: copyBytes(entry.value),
    key: copyBytes(entry.key),
    tag: "deleted",
  };
}
