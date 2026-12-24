// The `Storage` interface on the Blood engine. Works in Node and in Cloudflare Workers.
import { compareBytes, copyBytes } from "./bytes.js";
import { StorageException } from "./errors.js";
import type {
  Bytes,
  Change,
  CommitOutcome,
  CommitRequest,
  Entry,
  GarbageCollectionOptions,
  GarbageCollectionResult,
  KeyRange,
  RevisionId,
  RevisionInfo,
  ScanOptions,
  Snapshot,
  Storage,
  StorageError,
} from "./types.js";
import {
  type Edit,
  EngineError,
  type EngineFailure,
  type EngineRange,
  type Sql,
  WasmEngine,
  type WasmModule,
} from "./wasm-engine.js";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const PAGE_BYTES = 64 * 1024;
const PAGE_REVISIONS = 64;

export interface Connection {
  readonly sql: Sql;
  close(): void;
}

export interface Database extends Connection {
  /** Runs `body` in a transaction and rolls it back if `body` throws. */
  transaction(body: () => void): void;
  /**
   * Opens a second connection that keeps seeing the current data. Without it, garbage collection
   * keeps the trees that open snapshots read.
   */
  openView?(): Connection;
}

export interface StorageOptions {
  /** The time in milliseconds, for new revisions. */
  readonly clock?: () => bigint;
}

export function createStorage(
  module: WasmModule,
  database: Database,
  { clock = () => BigInt(Date.now()) }: StorageOptions = {},
): Storage {
  return translate(() => new BloodStorage(module, database, clock));
}

/** Reads that must not notice later garbage collection go through a view. */
interface View {
  root: Bytes | undefined;
  run<T>(body: () => T): T;
  close(): void;
  assertOpen(): void;
}

class BloodStorage implements Storage {
  readonly #engine: WasmEngine;
  readonly #database: Database;
  readonly #clock: () => bigint;
  readonly #views = new Set<View>();
  #closed = false;

  constructor(module: WasmModule, database: Database, clock: () => bigint) {
    this.#engine = new WasmEngine(module, database.sql, (body) =>
      database.transaction(body),
    );
    this.#database = database;
    this.#clock = clock;
    const timestamp = this.#now();
    database.transaction(() => void this.#engine.open(timestamp));
  }

  async head(): Promise<RevisionId> {
    this.#assertOpen();
    return translate(() => this.#head());
  }

  async snapshot(revision?: RevisionId): Promise<Snapshot> {
    this.#assertOpen();
    const wanted = revision && copy(revision);
    return translate(() => {
      const view = this.#openView();
      try {
        const { id, root } = view.run(() =>
          this.#revision(wanted ?? this.#head()),
        );
        view.root = root;
        return new BloodSnapshot(this.#engine, view, id, root);
      } catch (error) {
        view.close();
        throw error;
      }
    });
  }

  async commit(request: CommitRequest): Promise<CommitOutcome> {
    this.#assertOpen();
    if (!Array.isArray(request?.mutations)) throw invalidInput();
    const expected = copy(request.expected);
    const edits = request.mutations.map((mutation): Edit => {
      if (mutation.tag === "put")
        return { key: bytes(mutation.key), value: bytes(mutation.value) };
      if (mutation.tag === "delete") return { key: bytes(mutation.key) };
      throw invalidInput();
    });
    const metadata =
      request.metadata === undefined ? undefined : bytes(request.metadata);
    return translate((): CommitOutcome => {
      const timestamp = this.#now();
      try {
        const revision = this.#transaction(() =>
          this.#engine.commit(expected, edits, metadata, timestamp),
        );
        return { revision, tag: "committed" };
      } catch (error) {
        if (error instanceof EngineError && error.failure === "conflict")
          return { head: this.#head(), tag: "conflict" };
        throw error;
      }
    });
  }

  async revision(id: RevisionId): Promise<RevisionInfo> {
    this.#assertOpen();
    return translate(() => this.#revision(bytes(id)));
  }

  history(from?: RevisionId): AsyncIterable<RevisionInfo> {
    this.#assertOpen();
    return this.#iterateHistory(from && copy(from));
  }

  diff(
    from: RevisionId,
    to: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change> {
    this.#assertOpen();
    return this.#iterateDiff(copy(from), copy(to), bounds(range));
  }

  async collectGarbage({
    keepLatest,
    retain = [],
  }: GarbageCollectionOptions = {}): Promise<GarbageCollectionResult> {
    this.#assertOpen();
    const latest =
      keepLatest === Number.POSITIVE_INFINITY ? undefined : keepLatest;
    if (latest !== undefined && (!Number.isSafeInteger(latest) || latest < 1))
      throw invalidInput();
    if (retain.some((id) => bytes(id).length !== 32))
      throw new StorageException({ tag: "revision-not-found" });
    const pinned = this.#database.openView
      ? []
      : [...this.#views].flatMap(({ root }) => (root ? [root] : []));
    return translate(() =>
      this.#transaction(() =>
        this.#engine.collectGarbage({ keepLatest: latest, retain, pinned }),
      ),
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const view of this.#views) view.close();
    translate(() => this.#database.close());
  }

  async *#iterateHistory(from?: RevisionId): AsyncIterable<RevisionInfo> {
    this.#assertOpen();
    const view = translate(() => this.#openView());
    try {
      // Without a view of its own, a later page could be collected, so read everything now.
      const limit = this.#database.openView ? PAGE_REVISIONS : undefined;
      const page = (id?: RevisionId) =>
        translate(() =>
          view.run(() => this.#engine.history(id ?? this.#head(), limit)),
        );
      let revisions = page(from);
      for (;;) {
        for (const revision of revisions) {
          view.assertOpen();
          yield revision;
        }
        const next = revisions.at(-1)?.parent;
        if (!next || revisions.length !== limit) return;
        view.assertOpen();
        try {
          revisions = page(next);
        } catch (error) {
          if (
            error instanceof StorageException &&
            error.storageError.tag === "revision-not-found"
          )
            return;
          throw error;
        }
      }
    } finally {
      view.close();
    }
  }

  async *#iterateDiff(
    from: RevisionId,
    to: RevisionId,
    range: EngineRange | undefined,
  ): AsyncIterable<Change> {
    this.#assertOpen();
    const view = translate(() => this.#openView());
    try {
      // This holds the whole diff in memory.
      const changes = translate(() =>
        view.run(() => {
          const before = this.#revision(from).root;
          const after = this.#revision(to).root;
          return range ? this.#engine.diff(before, after, range) : [];
        }),
      );
      for (const change of changes) {
        view.assertOpen();
        const key = change.key.slice();
        const before = change.before?.slice();
        const after = change.after?.slice();
        if (before && after) yield { tag: "modified", key, before, after };
        else if (before) yield { tag: "deleted", key, before };
        else if (after) yield { tag: "added", key, after };
      }
    } finally {
      view.close();
    }
  }

  #head(): RevisionId {
    const id = this.#engine.readRoot("head");
    if (!id) throw new StorageException({ tag: "corruption" });
    return id;
  }

  #revision(id: RevisionId): RevisionInfo {
    const [found] = this.#engine.history(id, 1);
    if (!found) throw new StorageException({ tag: "revision-not-found" });
    return found;
  }

  #now(): bigint {
    const timestamp = this.#clock();
    if (timestamp < 0n || timestamp > MAX_U64) throw invalidInput();
    return timestamp;
  }

  #transaction<T>(body: () => T): T {
    let result: T | undefined;
    this.#database.transaction(() => {
      result = body();
    });
    return result as T;
  }

  #openView(): View {
    const own = this.#database.openView?.();
    const view: View = {
      root: undefined,
      run: (body) => (own ? this.#engine.withSql(own.sql, body) : body()),
      close: () => {
        if (this.#views.delete(view)) own?.close();
      },
      assertOpen: () => {
        if (!this.#views.has(view)) throw closed();
      },
    };
    this.#views.add(view);
    return view;
  }

  #assertOpen(): void {
    if (this.#closed) throw closed();
  }
}

class BloodSnapshot implements Snapshot {
  readonly revision: RevisionId;
  readonly #engine: WasmEngine;
  readonly #view: View;
  readonly #root: Bytes;

  constructor(
    engine: WasmEngine,
    view: View,
    revision: RevisionId,
    root: Bytes,
  ) {
    this.#engine = engine;
    this.#view = view;
    this.#root = root;
    this.revision = revision;
  }

  close(): void {
    this.#view.close();
  }

  async get(key: Bytes): Promise<Bytes | undefined> {
    this.#view.assertOpen();
    return (
      translate(() =>
        this.#view.run(() => this.#engine.get(this.#root, bytes(key))),
      ) ?? undefined
    );
  }

  async has(key: Bytes): Promise<boolean> {
    return (await this.get(key)) !== undefined;
  }

  scan({
    range,
    reverse = false,
    limit = Number.POSITIVE_INFINITY,
  }: ScanOptions = {}): AsyncIterable<Entry> {
    this.#view.assertOpen();
    if (
      typeof reverse !== "boolean" ||
      (limit !== Number.POSITIVE_INFINITY &&
        (!Number.isSafeInteger(limit) || limit < 0))
    )
      throw invalidInput();
    return this.#iterate(bounds(range), reverse, limit);
  }

  async *#iterate(
    range: EngineRange | undefined,
    reverse: boolean,
    limit: number,
  ): AsyncIterable<Entry> {
    if (!range) return;
    let { lower, upper } = range;
    let left = limit;
    while (left > 0) {
      this.#view.assertOpen();
      const page = translate(() =>
        this.#view.run(() =>
          this.#engine.scan(this.#root, {
            lower,
            upper,
            reverse,
            limit: Math.min(left, 0xffff_ffff),
            maxBytes: PAGE_BYTES,
          }),
        ),
      );
      let size = 0;
      for (const { key, value } of page) {
        this.#view.assertOpen();
        size += 8 + key.length + value.length;
        yield { key: key.slice(), value: value.slice() };
      }
      left -= page.length;
      const last = page.at(-1)?.key.slice();
      if (!last || size < PAGE_BYTES) return;
      if (!reverse) lower = after(last);
      else if (last.length > 0) upper = last;
      else return; // Nothing sorts before the empty key.
    }
  }
}

/** The range as `lower <= key < upper`, or undefined if no key can match. */
function bounds(range?: KeyRange): EngineRange | undefined {
  const [lower, upper] = [range?.lower, range?.upper].map((bound) => {
    if (!bound) return undefined;
    if (typeof bound.inclusive !== "boolean") throw invalidInput();
    return { inclusive: bound.inclusive, key: copy(bound.key) };
  });
  if (lower && upper && compareBytes(lower.key, upper.key) > 0)
    throw new StorageException({ tag: "invalid-range" });
  if (upper && !upper.inclusive && upper.key.length === 0) return undefined;
  return {
    lower: lower && (lower.inclusive ? lower.key : after(lower.key)),
    upper: upper && (upper.inclusive ? after(upper.key) : upper.key),
  };
}

/** The smallest key greater than `key`. */
function after(key: Bytes): Bytes {
  const next = new Uint8Array(key.length + 1);
  next.set(key);
  return next;
}

/** Checks a buffer that is copied into Wasm before the call returns. */
function bytes(value: Bytes): Bytes {
  if (!(value instanceof Uint8Array)) throw invalidInput();
  return value;
}

const copy = (value: Bytes) => copyBytes(bytes(value));
const invalidInput = () => new StorageException({ tag: "invalid-input" });
const closed = () => new StorageException({ tag: "closed" });

const ERRORS: Partial<Record<EngineFailure, StorageError>> = {
  "bad-input": { tag: "invalid-input" },
  corrupt: { tag: "corruption" },
  "missing-block": { tag: "corruption" },
  "revision-not-found": { tag: "revision-not-found" },
  "unsupported-format": { tag: "unsupported-format" },
};

/** Runs `body` and turns its failures into `StorageException`s. */
export function translate<T>(body: () => T): T {
  try {
    return body();
  } catch (error) {
    if (error instanceof StorageException) throw error;
    const known =
      error instanceof EngineError && error.failure && ERRORS[error.failure];
    if (known) throw new StorageException(known);
    const reason = (error instanceof Error && error.cause) || error;
    const message = reason instanceof Error ? reason.message : String(reason);
    throw new StorageException({ tag: "io", message }, message);
  }
}
