import { bytesEqual, bytesToHex, compareBytes, copyBytes } from "../bytes.js";
import { StorageException } from "../errors.js";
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
} from "../types.js";
import {
  decodeRevision,
  encodeRevision,
  type RevisionRecord,
} from "./binary.js";
import { hashBlock } from "./hash.js";
import { decodePayload, encodePayload, payloadHash } from "./payload.js";
import type {
  Block,
  GarbageCollectingPersistence,
  SnapshotView,
} from "./persistence.js";
import {
  buildTree,
  collectTreeHashes,
  diffInputs,
  mutateTree,
  replaceValue,
  scanTree,
  treeGet,
} from "./prolly.js";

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
  readonly #snapshots = new Set<EngineSnapshot>();
  readonly #views = new Set<SnapshotView>();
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
    const view = this.#openView();
    try {
      const id = revision ? requireBytes(revision) : view.head;
      const data = await readViewBlock(view, id);
      this.#assertOpen();
      if (!data)
        throw new StorageException({
          tag: revision ? "revision-not-found" : "corruption",
        });
      const snap = new EngineSnapshot(
        id,
        decodeRevision(data).root,
        (h) => requireViewBlock(view, h),
        () => {
          view.close();
          this.#snapshots.delete(snap);
        },
      );
      this.#snapshots.add(snap);
      return snap;
    } catch (error) {
      view.close();
      throw error;
    }
  }

  async commit(request: CommitRequest): Promise<CommitOutcome> {
    this.#assertOpen();
    if (!request || !Array.isArray(request.mutations)) {
      throw new StorageException({ tag: "invalid-input" });
    }
    const expected = requireBytes(request.expected);
    const input = request.mutations.map(copyMutation);
    const metadata =
      request.metadata === undefined
        ? undefined
        : requireBytes(request.metadata);
    const view = this.#openView();
    const head = view.head;
    let blocks: Block[];
    let revisionBlock: Block;
    try {
      if (!bytesEqual(expected, head)) return { head, tag: "conflict" };
      const payloads: Block[] = [];
      const mutations = [
        ...new Map(input.map((m) => [bytesToHex(m.key), m])).values(),
      ].map((m) => {
        if (m.tag === "delete") return m;
        const encoded = encodePayload(m.value);
        if (encoded.block) payloads.push(encoded.block);
        return { ...m, value: encoded.value };
      });
      const current = decodeRevision(await requireViewBlock(view, head));
      const single = mutations.length === 1 ? mutations[0] : undefined;
      const read = (hash: Hash) => requireViewBlock(view, hash);
      const replacement =
        single?.tag === "put"
          ? await replaceValue(current.root, single.key, single.value, read)
          : undefined;
      const tree =
        replacement ?? (await mutateTree(current.root, mutations, read));
      const revision: RevisionRecord = {
        ...(metadata === undefined ? {} : { metadata }),
        parent: head,
        root: tree.root,
        sequence: current.sequence + 1n,
        timestamp: this.#readTimestamp(),
      };
      revisionBlock = makeBlock(encodeRevision(revision));
      blocks = deduplicateBlocks([...payloads, ...tree.blocks, revisionBlock]);
    } finally {
      view.close();
    }
    // Publish against the live head, not the read transaction's head.
    this.#assertOpen();
    const published = await this.#persistence.publish({
      blocks,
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
    for (const s of this.#snapshots) s.close();
    for (const view of this.#views) view.close();
    await this.#persistence.close();
  }

  #openView(): SnapshotView {
    this.#assertOpen();
    const backend = this.#persistence.openView();
    const view: SnapshotView = {
      head: backend.head,
      read: (hash) => {
        this.#assertOpen();
        return backend.read(hash);
      },
      close: () => {
        if (this.#views.delete(view)) backend.close();
      },
    };
    this.#views.add(view);
    return view;
  }

  async *#iterateHistory(from?: RevisionId): AsyncIterable<RevisionInfo> {
    const view = this.#openView();
    try {
      let current: RevisionId | null = from ?? view.head;
      let first = true;
      while (current) {
        const data = await readViewBlock(view, current);
        this.#assertOpen();
        if (!data) {
          if (first)
            throw new StorageException({
              tag: from ? "revision-not-found" : "corruption",
            });
          return;
        }
        const record = decodeRevision(data);
        yield revisionInfo(current, record);
        current = record.parent;
        first = false;
      }
    } finally {
      view.close();
    }
  }

  async *#iterateDiff(
    fromId: RevisionId,
    toId: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change> {
    const view = this.#openView();
    try {
      yield* this.#diffView(view, fromId, toId, range);
    } finally {
      view.close();
    }
  }

  async *#diffView(
    view: SnapshotView,
    fromId: RevisionId,
    toId: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change> {
    const revision = async (id: RevisionId) => {
      const data = await readViewBlock(view, id);
      if (!data) throw new StorageException({ tag: "revision-not-found" });
      return decodeRevision(data);
    };
    const from = await revision(fromId);
    const to = await revision(toId);
    const read = (hash: Hash) => requireViewBlock(view, hash);
    if (bytesEqual(from.root, to.root)) return;
    for await (const [before, after] of diffInputs(
      from.root,
      to.root,
      read,
      range,
    )) {
      this.#assertOpen();
      if (!before && after) {
        yield added({ ...after, value: await readValue(after.value, read) });
      } else if (before && !after) {
        yield deleted({
          ...before,
          value: await readValue(before.value, read),
        });
      } else if (before && after && !bytesEqual(before.value, after.value)) {
        yield {
          after: await readValue(after.value, read),
          before: await readValue(before.value, read),
          key: copyBytes(before.key),
          tag: "modified",
        };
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
      const record: RevisionRecord | undefined =
        await this.#readRevisionOptional(current);
      if (!record) {
        if (count === 0)
          throw new StorageException(
            { tag: "corruption" },
            "named root missing",
          );
        break;
      }
      await this.#markRevision(current, reachable, retainedRevisions, record);
      current = record.parent;
      count += 1;
    }
  }

  async #markRevision(
    id: RevisionId,
    reachable: Map<string, Hash>,
    retainedRevisions: Set<string>,
    known?: RevisionRecord,
  ): Promise<void> {
    const record = known ?? (await this.#readRevision(id));
    const revisionKey = bytesToHex(id);
    reachable.set(revisionKey, copyBytes(id));
    retainedRevisions.add(revisionKey);
    const treeHashes = await collectTreeHashes(
      record.root,
      (hash) => this.#readTreeBlock(hash),
      (entry) => {
        const hash = payloadHash(entry.value);
        if (!hash) return;
        const id = bytesToHex(hash);
        if (reachable.has(id)) return;
        return this.#readTreeBlock(hash).then((block) => {
          decodePayload(block);
          reachable.set(id, hash);
        });
      },
      reachable,
    );
    for (const hash of treeHashes) reachable.set(bytesToHex(hash), hash);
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
    return data;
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
  readonly #root: Hash;
  #read: ((h: Hash) => Promise<Bytes>) | undefined;
  #release: (() => void) | undefined;
  constructor(
    revision: RevisionId,
    root: Hash,
    read: (h: Hash) => Promise<Bytes>,
    release: () => void,
  ) {
    this.#read = read;
    this.#release = release;
    this.revision = copyBytes(revision);
    this.#root = copyBytes(root);
  }

  close() {
    this.#read = undefined;
    this.#release?.();
    this.#release = undefined;
  }
  assertOpen() {
    if (!this.#read) throw new StorageException({ tag: "closed" });
  }
  #block = (h: Hash) => {
    const read = this.#read;
    if (!read) throw new StorageException({ tag: "closed" });
    return read(h);
  };
  async get(key: Key): Promise<Value | undefined> {
    const value = await treeGet(this.#root, requireBytes(key), this.#block);
    return value === undefined ? undefined : this.readValue(value);
  }

  async has(key: Key): Promise<boolean> {
    return (await this.get(key)) !== undefined;
  }

  readValue(value: Value): Promise<Value> {
    return readValue(value, this.#block);
  }

  scan(options?: ScanOptions): AsyncIterable<Entry> {
    this.assertOpen();
    const n = normalizeScanOptions(options);
    return iterateEntries(
      this,
      scanTree(this.#root, this.#block, n.range, n.reverse, n.limit),
    );
  }
}

async function* iterateEntries(
  engine: EngineSnapshot,
  entries: AsyncIterable<Entry>,
): AsyncIterable<Entry> {
  engine.assertOpen();
  for await (const entry of entries) {
    engine.assertOpen();
    yield {
      key: copyBytes(entry.key),
      value: await engine.readValue(entry.value),
    };
  }
}

async function readViewBlock(
  view: SnapshotView,
  hash: Hash,
): Promise<Bytes | undefined> {
  const data = await view.read(hash);
  if (data && !bytesEqual(hashBlock(data), hash)) {
    throw new StorageException({ tag: "corruption" }, "block hash mismatch");
  }
  return data;
}

async function requireViewBlock(
  view: SnapshotView,
  hash: Hash,
): Promise<Bytes> {
  const data = await readViewBlock(view, hash);
  if (!data)
    throw new StorageException(
      { tag: "corruption" },
      "referenced block is missing",
    );
  return data;
}

async function readValue(
  value: Value,
  read: (h: Hash) => Promise<Bytes>,
): Promise<Value> {
  const hash = payloadHash(value);
  return copyBytes(hash ? decodePayload(await read(hash)) : value.subarray(1));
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
