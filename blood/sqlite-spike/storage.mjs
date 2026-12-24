// The `Storage` interface of @supergranular/storage, with the Blood engine behind it. Works in Node and in
// Cloudflare Workers.
import { StorageException } from "../../packages/storage/dist/errors.js";
import { createStore, StoreFailure } from "./host.mjs";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const PAGE_BYTES = 64 * 1024;
const PAGE_REVISIONS = 64;

/**
 * `database` is {
 *   sql, transaction: as for `createStore`,
 *   close(),
 *   openView?(): { sql, close() }, a second connection that keeps seeing the current data
 * }.
 * Without `openView`, garbage collection keeps the trees that open snapshots read.
 */
export function createStorage(module, database, { clock } = {}) {
  return translate(
    () =>
      new BloodStorage(module, database, clock ?? (() => BigInt(Date.now()))),
  );
}

class BloodStorage {
  #store;
  #database;
  #clock;
  #views = new Set();
  #closed = false;

  constructor(module, database, clock) {
    this.#store = createStore(module, database.sql, database.transaction);
    this.#database = database;
    this.#clock = clock;
    const timestamp = this.#now();
    database.transaction(() => this.#store.open(timestamp));
  }

  async head() {
    this.#assertOpen();
    return translate(() => this.#head());
  }

  async snapshot(revision) {
    this.#assertOpen();
    const wanted = revision && copy(revision);
    return translate(() => {
      const view = this.#openView();
      try {
        const { id, root } = view.run(() => {
          const [found] = this.#store.history(wanted ?? this.#head(), 1);
          return found;
        });
        view.root = root;
        return new BloodSnapshot(this.#store, view, id, root);
      } catch (error) {
        view.close();
        throw error;
      }
    });
  }

  async commit(request) {
    this.#assertOpen();
    if (!Array.isArray(request?.mutations)) throw invalidInput();
    const expected = copy(request.expected);
    const edits = request.mutations.map((mutation) => {
      if (mutation.tag === "put")
        return { key: bytes(mutation.key), value: bytes(mutation.value) };
      if (mutation.tag === "delete") return { key: bytes(mutation.key) };
      throw invalidInput();
    });
    const metadata =
      request.metadata === undefined ? undefined : bytes(request.metadata);
    return translate(() => {
      const timestamp = this.#now();
      let revision;
      try {
        this.#database.transaction(() => {
          revision = this.#store.commit(expected, edits, metadata, timestamp);
        });
      } catch (error) {
        if (error instanceof StoreFailure && error.message === "conflict")
          return { head: this.#head(), tag: "conflict" };
        throw error;
      }
      return { revision, tag: "committed" };
    });
  }

  async revision(id) {
    this.#assertOpen();
    return translate(() => this.#store.history(bytes(id), 1)[0]);
  }

  history(from) {
    this.#assertOpen();
    return this.#iterateHistory(from && copy(from));
  }

  diff(from, to, range) {
    this.#assertOpen();
    return this.#iterateDiff(copy(from), copy(to), bounds(range));
  }

  async collectGarbage({ keepLatest, retain = [] } = {}) {
    this.#assertOpen();
    if (keepLatest === Number.POSITIVE_INFINITY) keepLatest = undefined;
    if (
      keepLatest !== undefined &&
      (!Number.isSafeInteger(keepLatest) || keepLatest < 1)
    )
      throw invalidInput();
    if (retain.some((id) => bytes(id).length !== 32))
      throw new StorageException({ tag: "revision-not-found" });
    const pinned = this.#database.openView
      ? []
      : [...this.#views].flatMap(({ root }) => (root ? [root] : []));
    return translate(() => {
      let result;
      this.#database.transaction(() => {
        result = this.#store.collectGarbage({ keepLatest, retain, pinned });
      });
      return result;
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const view of this.#views) view.close();
    translate(() => this.#database.close());
  }

  async *#iterateHistory(from) {
    this.#assertOpen();
    const view = translate(() => this.#openView());
    try {
      // Without a view of its own, a later page could be collected, so read everything now.
      const limit = this.#database.openView ? PAGE_REVISIONS : undefined;
      const page = (id) =>
        translate(() =>
          view.run(() => this.#store.history(id ?? this.#head(), limit)),
        );
      let revisions = page(from);
      for (;;) {
        for (const revision of revisions) {
          view.assertOpen();
          yield revision;
        }
        const next = revisions.at(-1).parent;
        if (!next || revisions.length !== limit) return;
        view.assertOpen();
        try {
          revisions = page(next);
        } catch (error) {
          if (error.storageError?.tag === "revision-not-found") return;
          throw error;
        }
      }
    } finally {
      view.close();
    }
  }

  async *#iterateDiff(from, to, range) {
    this.#assertOpen();
    const view = translate(() => this.#openView());
    try {
      // This holds the whole diff in memory.
      const changes = translate(() =>
        view.run(() => {
          const [a, b] = [from, to].map(
            (id) => this.#store.history(id, 1)[0].root,
          );
          return range ? this.#store.diff(a, b, range) : [];
        }),
      );
      for (const { key, before, after } of changes) {
        view.assertOpen();
        const change = { key: key.slice() };
        if (before) change.before = before.slice();
        if (after) change.after = after.slice();
        change.tag = before ? (after ? "modified" : "deleted") : "added";
        yield change;
      }
    } finally {
      view.close();
    }
  }

  #head() {
    const id = this.#store.readRoot("head");
    if (!id) throw new StorageException({ tag: "corruption" });
    return id;
  }

  #now() {
    const timestamp = this.#clock();
    if (timestamp < 0n || timestamp > MAX_U64) throw invalidInput();
    return timestamp;
  }

  /** Reads that must not notice later garbage collection go through a view. */
  #openView() {
    const own = this.#database.openView?.();
    const view = {
      root: undefined,
      run: (body) => (own ? this.#store.withSql(own.sql, body) : body()),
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

  #assertOpen() {
    if (this.#closed) throw closed();
  }
}

class BloodSnapshot {
  #store;
  #view;
  #root;

  constructor(store, view, revision, root) {
    this.#store = store;
    this.#view = view;
    this.#root = root;
    this.revision = revision;
  }

  close() {
    this.#view.close();
  }

  async get(key) {
    this.#view.assertOpen();
    return (
      translate(() =>
        this.#view.run(() => this.#store.get(this.#root, bytes(key))),
      ) ?? undefined
    );
  }

  async has(key) {
    return (await this.get(key)) !== undefined;
  }

  scan({ range, reverse = false, limit = Number.POSITIVE_INFINITY } = {}) {
    this.#view.assertOpen();
    if (
      typeof reverse !== "boolean" ||
      (limit !== Number.POSITIVE_INFINITY &&
        (!Number.isSafeInteger(limit) || limit < 0))
    )
      throw invalidInput();
    return this.#iterate(bounds(range), reverse, limit);
  }

  async *#iterate(range, reverse, limit) {
    if (!range) return;
    let { lower, upper } = range;
    let left = limit;
    while (left > 0) {
      this.#view.assertOpen();
      const page = translate(() =>
        this.#view.run(() =>
          this.#store.scan(this.#root, {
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
      if (size < PAGE_BYTES) return;
      const last = page.at(-1).key.slice();
      if (!reverse) lower = after(last);
      else if (last.length > 0) upper = last;
      else return; // Nothing sorts before the empty key.
    }
  }
}

/** The range as `lower <= key < upper`, or undefined if no key can match. */
function bounds(range) {
  const [lower, upper] = [range?.lower, range?.upper].map((bound) => {
    if (!bound) return undefined;
    if (typeof bound.inclusive !== "boolean") throw invalidInput();
    return { inclusive: bound.inclusive, key: copy(bound.key) };
  });
  if (lower && upper && compare(lower.key, upper.key) > 0)
    throw new StorageException({ tag: "invalid-range" });
  if (upper && !upper.inclusive && upper.key.length === 0) return undefined;
  return {
    lower: lower && (lower.inclusive ? lower.key : after(lower.key)),
    upper: upper && (upper.inclusive ? after(upper.key) : upper.key),
  };
}

/** The smallest key greater than `key`. */
function after(key) {
  const next = new Uint8Array(key.length + 1);
  next.set(key);
  return next;
}

function compare(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** Checks a buffer that is copied into Wasm before the call returns. */
function bytes(value) {
  if (!(value instanceof Uint8Array)) throw invalidInput();
  return value;
}

const copy = (value) => bytes(value).slice();
const invalidInput = () => new StorageException({ tag: "invalid-input" });
const closed = () => new StorageException({ tag: "closed" });

const TAGS = {
  "bad-input": "invalid-input",
  corrupt: "corruption",
  "missing-block": "corruption",
  "revision-not-found": "revision-not-found",
  "unsupported-format": "unsupported-format",
};

/** Runs `body` and turns its failures into the errors of @supergranular/storage. */
function translate(body) {
  try {
    return body();
  } catch (error) {
    if (error instanceof StorageException) throw error;
    const tag = error instanceof StoreFailure && TAGS[error.message];
    if (tag) throw new StorageException({ tag });
    const { message } = error.cause ?? error;
    throw new StorageException({ tag: "io", message }, message);
  }
}
