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
        const ptr = allocate(input.length);
        new Uint8Array(api.memory.buffer).set(input, ptr);
        return [ptr, input.length];
      });
      const out = outputLength > 0 ? allocate(outputLength) : 0;
      if (outputLength > 0) args.push(out, outputLength);
      hostError = undefined;
      const status = api[name](...args);
      if (status < NOT_FOUND || status === 0) {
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

  function read(name, key, guess) {
    const first = call(name, [key], guess);
    if (first.status === NOT_FOUND) return null;
    return first.output ?? call(name, [key], first.status).output;
  }

  return {
    createTables: () => void call("kbs_create_tables", []),
    readRoot: (name) => read("kbs_read_root", encode(name), 32),
    readBlock: (hash) => read("kbs_read_block", hash, 16 * 1024),
    /** Returns "ok", or why nothing was saved. */
    publish(name, expected, next, blocks) {
      try {
        transaction(() =>
          call("kbs_publish", [
            encode(name),
            expected ?? new Uint8Array(),
            next,
            frameBlocks(blocks),
          ]),
        );
        return "ok";
      } catch (error) {
        if (error instanceof StoreFailure && !error.cause) return error.message;
        throw error;
      }
    },
  };
}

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
