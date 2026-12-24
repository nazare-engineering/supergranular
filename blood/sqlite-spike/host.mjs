// Runs kbs-sqlite.wasm on a host's SQLite. Works in Node and in Cloudflare Workers.
const FAILURES = {
  [-2]: "database",
  [-3]: "conflict",
  [-4]: "missing-block",
  [-5]: "bad-input",
  [-6]: "corrupt",
};
const NOT_FOUND = -1;
const HOST_FAILED = -2;

/** For scans without a limit. */
const NO_LIMIT = 0xffff_ffff;

class StoreFailure extends Error {}

/**
 * `sql` is { exec(sql), run(sql, a, b): rows changed, get(sql, a): Uint8Array | undefined }.
 * `transaction(body)` runs `body` in a transaction and rolls it back if `body` throws.
 */
export function createStore(module, sql, transaction) {
  let api;
  let value; // Kept between kbs_sql_get and kbs_sql_take.
  let hostError;
  let trapped = false;

  // Fresh views every time: memory can move whenever Wasm allocates.
  const copyOut = (ptr, length) =>
    new Uint8Array(api.memory.buffer, ptr >>> 0, length >>> 0).slice();
  const text = (ptr, length) => new TextDecoder().decode(copyOut(ptr, length));
  const guard =
    (body) =>
    (...args) => {
      try {
        return body(...args);
      } catch (error) {
        hostError = error;
        return HOST_FAILED;
      }
    };

  const env = {
    kbs_sql_exec: guard((s, sn) => {
      sql.exec(text(s, sn));
      return 1;
    }),
    kbs_sql_run: guard((s, sn, a, an, b, bn) =>
      sql.run(text(s, sn), copyOut(a, an), copyOut(b, bn)),
    ),
    kbs_sql_get: guard((s, sn, a, an) => {
      value = sql.get(text(s, sn), copyOut(a, an));
      return value ? value.length : NOT_FOUND;
    }),
    kbs_sql_take: (ptr, length) => {
      new Uint8Array(api.memory.buffer, ptr >>> 0, length >>> 0).set(value);
      value = undefined;
    },
  };

  api = new WebAssembly.Instance(module, { env }).exports;
  api.__wasm_call_ctors?.();

  function call(name, inputs, outputLength = 0) {
    if (trapped) throw new Error("this Wasm instance has trapped");
    const buffers = [];
    const allocate = (length) => {
      const size = Math.max(length, 1);
      const ptr = api.blood_alloc(size, 16) >>> 0;
      if (ptr === 0) throw new Error("Wasm allocation failed");
      buffers.push([ptr, size]);
      return ptr;
    };
    try {
      const args = inputs.flatMap((input) => {
        if (typeof input === "number") return [input];
        const ptr = allocate(input.length);
        new Uint8Array(api.memory.buffer).set(input, ptr);
        return [ptr, input.length];
      });
      const out = outputLength > 0 ? allocate(outputLength) : 0;
      if (outputLength > 0) args.push(out, outputLength);
      hostError = undefined;
      const status = api[name](...args);
      // 0 is an empty result. Only native C calls use it for a trap.
      if (status < NOT_FOUND) {
        throw new StoreFailure(FAILURES[status] ?? `status ${status}`, {
          cause: hostError,
        });
      }
      return {
        status,
        output:
          status >= 0 && status <= outputLength
            ? copyOut(out, status)
            : undefined,
      };
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) trapped = true;
      throw error;
    } finally {
      if (!trapped)
        for (const [ptr, size] of buffers) api.blood_free(ptr, size);
    }
  }

  /** Calls again with a larger buffer if the result doesn't fit in `guess` bytes. */
  function read(name, inputs, guess) {
    const first = call(name, inputs, guess);
    if (first.status === NOT_FOUND) return null;
    return first.output ?? call(name, inputs, first.status).output;
  }

  /** Runs `body` in a transaction. Returns its result, or why nothing was saved. */
  function write(body) {
    let result;
    try {
      transaction(() => {
        result = body();
      });
      return result;
    } catch (error) {
      if (error instanceof StoreFailure && !error.cause) return error.message;
      throw error;
    }
  }

  return {
    createTables: () => void call("kbs_create_tables", []),
    readRoot: (name) => read("kbs_read_root", [encode(name)], 32),
    readBlock: (hash) => read("kbs_read_block", [hash], 16 * 1024),
    /** Returns "ok", or why nothing was saved. */
    publish: (name, expected, next, blocks) =>
      write(() => {
        call("kbs_publish", [
          encode(name),
          expected ?? new Uint8Array(),
          next,
          frameBlocks(blocks),
        ]);
        return "ok";
      }),
    /** Applies edits to a tree. Returns the new root, or why nothing was saved. */
    apply: (name, expected, edits) =>
      write(
        () =>
          call(
            "kbs_apply",
            [encode(name), expected ?? new Uint8Array(), frameEdits(edits)],
            32,
          ).output,
      ),
    get: (root, key) => read("kbs_get", [root, key], 1024),
    /** Entries with `lower <= key < upper`. Leave out a bound for no limit. */
    scan: (root, { lower, upper, reverse = false, limit = NO_LIMIT } = {}) =>
      parseEntries(
        read(
          "kbs_scan",
          [root, lower ?? NONE, upper ?? NONE, Number(reverse), limit],
          64 * 1024,
        ),
      ),
    diff: (from, to, { lower, upper } = {}) =>
      parseChanges(
        read("kbs_diff", [from, to, lower ?? NONE, upper ?? NONE], 64 * 1024),
      ),
  };
}

const NONE = new Uint8Array();
const encode = (name) => new TextEncoder().encode(name);

/** `u32 length || data` for each block, big-endian. */
export function frameBlocks(blocks) {
  const framed = new Uint8Array(blocks.reduce((n, b) => n + 4 + b.length, 0));
  const view = new DataView(framed.buffer);
  let offset = 0;
  for (const block of blocks) {
    view.setUint32(offset, block.length);
    framed.set(block, offset + 4);
    offset += 4 + block.length;
  }
  return framed;
}

/** `1 || key || value` to put and `0 || key` to delete, with `u32 length || bytes` fields. */
export function frameEdits(edits) {
  const size = ({ key, value }) =>
    5 + key.length + (value ? 4 + value.length : 0);
  const framed = new Uint8Array(edits.reduce((n, edit) => n + size(edit), 0));
  const view = new DataView(framed.buffer);
  let offset = 0;
  const push = (bytes) => {
    view.setUint32(offset, bytes.length);
    framed.set(bytes, offset + 4);
    offset += 4 + bytes.length;
  };
  for (const { key, value } of edits) {
    framed[offset++] = value ? 1 : 0;
    push(key);
    if (value) push(value);
  }
  return framed;
}

function reader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let offset = 0;
  return {
    done: () => offset === bytes.length,
    byte: () => bytes[offset++],
    span() {
      const start = offset + 4;
      offset = start + view.getUint32(offset);
      return bytes.subarray(start, offset);
    },
  };
}

export function parseEntries(bytes) {
  const entries = [];
  const r = reader(bytes);
  while (!r.done()) entries.push({ key: r.span(), value: r.span() });
  return entries;
}

/** Each change has `before`, `after` or both. */
export function parseChanges(bytes) {
  const changes = [];
  const r = reader(bytes);
  while (!r.done()) {
    const kind = r.byte();
    const change = { key: r.span() };
    if (kind & 2) change.before = r.span();
    if (kind & 1) change.after = r.span();
    changes.push(change);
  }
  return changes;
}
