// Runs storage.wasm, the Blood engine, on a host's SQLite. Works in Node and in Cloudflare Workers.
import type { Bytes, GarbageCollectionResult, RevisionInfo } from "./types.js";

/** A `WebAssembly.Module`. That name needs type libraries that not every project has. */
export type WasmModule = object;

/** What the engine needs from SQLite. Every `?` binds a BLOB. */
export interface Sql {
  exec(query: string): void;
  /** Binds both values and returns how many rows changed. */
  run(query: string, a: Bytes, b: Bytes): number;
  /** The first column of the first row. */
  get(query: string, a: Bytes): Bytes | undefined;
}

export interface Edit {
  readonly key: Bytes;
  /** Left out to delete the key. */
  readonly value?: Bytes;
}

/** `lower <= key < upper`. Leave out a bound for no limit. */
export interface EngineRange {
  readonly lower?: Bytes | undefined;
  readonly upper?: Bytes | undefined;
}

export interface EngineScan extends EngineRange {
  readonly reverse?: boolean;
  readonly limit?: number;
  /** Stops after the entry that reaches this size, counting 8 bytes for each entry's lengths. */
  readonly maxBytes?: number;
}

export interface EngineEntry {
  readonly key: Bytes;
  readonly value: Bytes;
}

/** Has `before`, `after` or both. */
export interface EngineChange {
  readonly key: Bytes;
  before?: Bytes;
  after?: Bytes;
}

export type EngineFailure =
  | "database"
  | "conflict"
  | "missing-block"
  | "bad-input"
  | "corrupt"
  | "revision-not-found"
  | "unsupported-format";

/** `cause` is the host's own error, if there was one. */
export class EngineError extends Error {
  readonly failure: EngineFailure | undefined;

  constructor(status: number, cause: unknown) {
    const failure = FAILURES[status];
    super(failure ?? `status ${status}`, { cause });
    this.failure = failure;
  }
}

const FAILURES: Partial<Record<number, EngineFailure>> = {
  [-2]: "database",
  [-3]: "conflict",
  [-4]: "missing-block",
  [-5]: "bad-input",
  [-6]: "corrupt",
  [-7]: "revision-not-found",
  [-8]: "unsupported-format",
};
const NOT_FOUND = -1;
const HOST_FAILED = -2;

/** For scans without a limit. */
const NO_LIMIT = 0xffff_ffff;
/** For garbage collection that keeps every revision. */
const KEEP_ALL = 0xffff_ffff_ffff_ffffn;
const NONE = new Uint8Array();

type Argument = number | bigint;

interface Exports {
  readonly memory: { readonly buffer: ArrayBuffer };
  __wasm_call_ctors?(): void;
  blood_alloc(size: number, alignment: number): number;
  blood_free(pointer: number, size: number): void;
}

/**
 * `transaction(body)` runs `body` in a transaction and rolls it back if `body` throws. The engine's
 * failures are thrown as an `EngineError`, except where a method says otherwise.
 */
export class WasmEngine {
  #overflow: Bytes | undefined;
  readonly #mainSql: Sql;
  readonly #transaction: (body: () => void) => void;
  readonly #api: Exports;
  #sql: Sql;
  #value: Bytes | undefined; // Kept between supergranular_sql_get and supergranular_sql_take.
  #hostError: unknown;
  #trapped = false;

  constructor(
    module: WasmModule,
    sql: Sql,
    transaction: (body: () => void) => void,
  ) {
    this.#mainSql = sql;
    this.#sql = sql;
    this.#transaction = transaction;
    const env = {
      supergranular_output: this.#guard((pointer, length) => {
        this.#overflow = this.#copyOut(pointer, length);
        return length;
      }),
      supergranular_sql_exec: this.#guard((s, sn) => {
        this.#sql.exec(this.#text(s, sn));
        return 1;
      }),
      supergranular_sql_run: this.#guard((s, sn, a, an, b, bn) =>
        this.#sql.run(
          this.#text(s, sn),
          this.#copyOut(a, an),
          this.#copyOut(b, bn),
        ),
      ),
      supergranular_sql_get: this.#guard((s, sn, a, an) => {
        this.#value = this.#sql.get(this.#text(s, sn), this.#copyOut(a, an));
        return this.#value ? this.#value.length : NOT_FOUND;
      }),
      supergranular_sql_take: (pointer: number, length: number) => {
        if (this.#value) this.#view(pointer, length).set(this.#value);
        this.#value = undefined;
      },
    };
    this.#api = new WebAssembly.Instance(module as WebAssembly.Module, { env })
      .exports as Exports;
    this.#api.__wasm_call_ctors?.();
  }

  /** Runs `body`, which must be synchronous, with all reads going to `sql`. */
  withSql<T>(sql: Sql, body: () => T): T {
    this.#sql = sql;
    try {
      return body();
    } finally {
      this.#sql = this.#mainSql;
    }
  }

  /**
   * Creates the store if it's new, and returns the head revision's id. Run `open`, `commit` and
   * `collectGarbage` in a transaction.
   */
  open(timestamp: bigint): Bytes {
    return this.#hash("supergranular_open", [timestamp]);
  }

  commit(
    expected: Bytes,
    edits: readonly Edit[],
    metadata: Bytes | undefined,
    timestamp: bigint,
  ): Bytes {
    return this.#hash("supergranular_commit", [
      expected,
      frameEdits(edits),
      Number(metadata !== undefined),
      metadata ?? NONE,
      timestamp,
    ]);
  }

  /** Up to `limit` revisions, newest first. */
  history(from: Bytes, limit = NO_LIMIT): RevisionInfo[] {
    const guess = limit === 1 ? 1024 : 16 * 1024;
    return parseHistory(
      this.#list("supergranular_history", [from, limit], guess),
    );
  }

  /** `pinned` lists tree roots to keep for open snapshots. */
  collectGarbage({
    keepLatest = KEEP_ALL,
    retain = [],
    pinned = [],
  }: {
    readonly keepLatest?: number | bigint | undefined;
    readonly retain?: readonly Bytes[];
    readonly pinned?: readonly Bytes[];
  } = {}): GarbageCollectionResult {
    const output = this.#hash("supergranular_collect_garbage", [
      BigInt(keepLatest),
      joinHashes(retain),
      joinHashes(pinned),
    ]);
    const view = new DataView(output.buffer, output.byteOffset);
    const count = (index: number) => Number(view.getBigUint64(index * 8));
    return {
      deletedBlocks: count(0),
      retainedBlocks: count(1),
      retainedRevisions: count(2),
      scannedBlocks: count(3),
    };
  }

  createTables(): void {
    this.#call("supergranular_create_tables", []);
  }

  readRoot(name: string): Bytes | null {
    return this.#read("supergranular_read_root", [encode(name)], 32);
  }

  readBlock(hash: Bytes): Bytes | null {
    return this.#read("supergranular_read_block", [hash], 16 * 1024);
  }

  /** Runs in its own transaction. Returns "ok", or why nothing was saved. */
  publish(
    name: string,
    expected: Bytes | null,
    next: Bytes,
    blocks: readonly Bytes[],
  ): "ok" | EngineFailure {
    return this.#write(() => {
      this.#call("supergranular_publish", [
        encode(name),
        expected ?? NONE,
        next,
        frameBlocks(blocks),
      ]);
      return "ok";
    });
  }

  /** Applies edits to a tree in its own transaction. Returns the new root, or why nothing was saved. */
  apply(
    name: string,
    expected: Bytes | null,
    edits: readonly Edit[],
  ): Bytes | EngineFailure {
    return this.#write(() =>
      this.#hash("supergranular_apply", [
        encode(name),
        expected ?? NONE,
        frameEdits(edits),
      ]),
    );
  }

  head(): Bytes {
    return this.#hash("supergranular_head", []);
  }

  revision(id: Bytes): RevisionInfo {
    const [revision] = this.history(id, 1);
    if (!revision) throw new EngineError(-7, undefined);
    return revision;
  }

  contains(root: Bytes, key: Bytes): boolean {
    return this.#call("supergranular_contains", [root, key]).status === 1;
  }

  get(root: Bytes, key: Bytes): Bytes | null {
    return this.#read("supergranular_get", [root, key], 1024);
  }

  scan(root: Bytes, options: EngineScan = {}): EngineEntry[] {
    return this.scanPage(root, options).entries;
  }

  scanPage(
    root: Bytes,
    {
      lower,
      upper,
      reverse = false,
      limit = NO_LIMIT,
      maxBytes = NO_LIMIT,
    }: EngineScan,
    resume: Bytes = NONE,
  ) {
    const data = this.#list(
      "supergranular_scan",
      [
        root,
        lower ?? NONE,
        upper ?? NONE,
        Number(reverse),
        limit,
        maxBytes,
        resume,
      ],
      64 * 1024 + 4,
    );
    const end = data.length - 4;
    const split =
      end - new DataView(data.buffer, data.byteOffset).getUint32(end);
    return {
      entries: parseEntries(data.subarray(0, split)),
      resume: data.slice(split, end),
    };
  }

  diff(from: Bytes, to: Bytes, range: EngineRange = {}): EngineChange[] {
    return this.diffPage(from, to, range, NO_LIMIT).changes;
  }

  diffPage(
    from: Bytes,
    to: Bytes,
    { lower, upper }: EngineRange,
    maxBytes: number,
  ) {
    const data = this.#list(
      "supergranular_diff",
      [from, to, lower ?? NONE, upper ?? NONE, maxBytes],
      64 * 1024,
    );
    return { changes: parseChanges(data), full: data.length >= maxBytes };
  }

  // A fresh view every time: memory can move whenever Wasm allocates.
  #view(pointer: number, length: number): Uint8Array {
    return new Uint8Array(this.#api.memory.buffer, pointer >>> 0, length >>> 0);
  }

  #copyOut(pointer: number, length: number): Bytes {
    return this.#view(pointer, length).slice();
  }

  #text(pointer: number, length: number): string {
    return decoder.decode(this.#copyOut(pointer, length));
  }

  /** Reports errors as a status, because an exception would skip Blood's cleanup. */
  #guard<A extends number[]>(body: (...args: A) => number) {
    return (...args: A): number => {
      try {
        return body(...args);
      } catch (error) {
        this.#hostError = error;
        return HOST_FAILED;
      }
    };
  }

  #call(name: string, inputs: readonly (Argument | Bytes)[], outputLength = 0) {
    if (this.#trapped) throw new Error("this Wasm instance has trapped");
    const buffers: [pointer: number, size: number][] = [];
    const allocate = (length: number) => {
      const size = Math.max(length, 1);
      const pointer = this.#api.blood_alloc(size, 16) >>> 0;
      if (pointer === 0) throw new Error("Wasm allocation failed");
      buffers.push([pointer, size]);
      return pointer;
    };
    try {
      const args = inputs.flatMap((input): Argument[] => {
        if (typeof input !== "object") return [input];
        const pointer = allocate(input.length);
        this.#view(pointer, input.length).set(input);
        return [pointer, input.length];
      });
      const out = outputLength > 0 ? allocate(outputLength) : 0;
      if (outputLength > 0) args.push(out, outputLength);
      this.#overflow = undefined;
      this.#hostError = undefined;
      const functions = this.#api as unknown as Record<
        string,
        (...args: Argument[]) => number
      >;
      const status = functions[name]?.(...args) ?? HOST_FAILED;
      if (status < NOT_FOUND) throw new EngineError(status, this.#hostError);
      return {
        status,
        output:
          status >= 0 && status <= outputLength
            ? this.#copyOut(out, status)
            : this.#overflow,
      };
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) this.#trapped = true;
      throw error;
    } finally {
      this.#overflow = undefined;
      if (!this.#trapped)
        for (const [pointer, size] of buffers)
          this.#api.blood_free(pointer, size);
    }
  }

  /** Oversized results are copied by the host callback before Blood frees them. */
  #read(
    name: string,
    inputs: readonly (Argument | Bytes)[],
    guess: number,
  ): Bytes | null {
    const first = this.#call(name, inputs, guess);
    if (first.status === NOT_FOUND) return null;
    const output = first.output;
    if (!output) throw new Error(`${name} returned no output`);
    return output;
  }

  /** For results that always exist, though they can be empty. */
  #list(name: string, inputs: readonly (Argument | Bytes)[], guess: number) {
    return this.#read(name, inputs, guess) ?? NONE;
  }

  /** For results of exactly 32 bytes. */
  #hash(name: string, inputs: readonly (Argument | Bytes)[]): Bytes {
    const { output } = this.#call(name, inputs, 32);
    if (output?.length !== 32) throw new Error(`${name} returned no hash`);
    return output;
  }

  #write<T>(body: () => T): T | EngineFailure {
    let result: T | undefined;
    try {
      this.#transaction(() => {
        result = body();
      });
    } catch (error) {
      if (error instanceof EngineError && error.failure && !error.cause)
        return error.failure;
      throw error;
    }
    return result as T;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (name: string) => encoder.encode(name);

/** `u32 length || data` for each block, big-endian. */
export function frameBlocks(blocks: readonly Bytes[]): Bytes {
  const w = writer(blocks.reduce((size, block) => size + 4 + block.length, 0));
  for (const block of blocks) w.span(block);
  return w.framed;
}

/** `1 || key || value` to put and `0 || key` to delete, with `u32 length || bytes` fields. */
export function frameEdits(edits: readonly Edit[]): Bytes {
  const w = writer(
    edits.reduce(
      (size, { key, value }) =>
        size + 5 + key.length + (value ? 4 + value.length : 0),
      0,
    ),
  );
  for (const { key, value } of edits) {
    w.byte(value ? 1 : 0);
    w.span(key);
    if (value) w.span(value);
  }
  return w.framed;
}

function writer(size: number) {
  const framed = new Uint8Array(size);
  const view = new DataView(framed.buffer);
  let offset = 0;
  return {
    framed,
    byte(value: number) {
      framed[offset++] = value;
    },
    span(bytes: Bytes) {
      view.setUint32(offset, bytes.length);
      framed.set(bytes, offset + 4);
      offset += 4 + bytes.length;
    },
  };
}

function joinHashes(hashes: readonly Bytes[]): Bytes {
  const joined = new Uint8Array(hashes.length * 32);
  hashes.forEach((hash, index) => {
    joined.set(hash, index * 32);
  });
  return joined;
}

function reader(bytes: Bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let offset = 0;
  return {
    done: () => offset === bytes.length,
    byte: () => view.getUint8(offset++),
    u64() {
      offset += 8;
      return view.getBigUint64(offset - 8);
    },
    take(length: number) {
      offset += length;
      return bytes.slice(offset - length, offset);
    },
    span() {
      const start = offset + 4;
      offset = start + view.getUint32(offset);
      return bytes.subarray(start, offset);
    },
  };
}

export function parseEntries(bytes: Bytes): EngineEntry[] {
  const entries: EngineEntry[] = [];
  const r = reader(bytes);
  while (!r.done()) entries.push({ key: r.span(), value: r.span() });
  return entries;
}

export function parseChanges(bytes: Bytes): EngineChange[] {
  const changes: EngineChange[] = [];
  const r = reader(bytes);
  while (!r.done()) {
    const kind = r.byte();
    const change: EngineChange = { key: r.span() };
    if (kind & 2) change.before = r.span();
    if (kind & 1) change.after = r.span();
    changes.push(change);
  }
  return changes;
}

/** Transport records emitted by Blood's pack_records. */
export function parseHistory(bytes: Bytes): RevisionInfo[] {
  const revisions: RevisionInfo[] = [];
  const r = reader(bytes);
  while (!r.done()) {
    const id = r.take(32);
    const root = r.take(32);
    const timestamp = r.u64();
    const parent = r.byte() ? r.take(32) : null;
    revisions.push({
      id,
      root,
      timestamp,
      parent,
      ...(r.byte() ? { metadata: r.span().slice() } : {}),
    });
  }
  return revisions;
}
