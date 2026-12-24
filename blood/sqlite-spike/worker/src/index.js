import { DurableObject } from "cloudflare:workers";
import module from "../../dist/kbs-sqlite.wasm";
import { createStore } from "../../host.mjs";

/** One KBS store. Blood runs as Wasm inside the object and uses its built-in SQLite. */
export class KbsStore extends DurableObject {
  #store;

  constructor(ctx, env) {
    super(ctx, env);
    const { sql } = ctx.storage;
    this.#store = createStore(
      module,
      {
        exec: (query) => void sql.exec(query),
        run(query, a, b) {
          sql.exec(query, a.buffer, b.buffer);
          return sql.exec("SELECT changes() AS n").one().n;
        },
        get(query, a) {
          const [row] = sql.exec(query, a.buffer).raw();
          return row && new Uint8Array(row[0]);
        },
      },
      (body) => ctx.storage.transactionSync(body),
    );
    this.#store.createTables();
  }

  readRoot(name) {
    return this.#store.readRoot(name);
  }

  readBlock(hash) {
    return this.#store.readBlock(hash);
  }

  publish(name, expected, next, blocks) {
    return this.#store.publish(name, expected, next, blocks);
  }

  apply(name, expected, edits) {
    return this.#store.apply(name, expected, edits);
  }

  get(root, key) {
    return this.#store.get(root, key);
  }

  scan(root, options) {
    return this.#store.scan(root, options);
  }

  diff(from, to, options) {
    return this.#store.diff(from, to, options);
  }
}

export default {
  fetch: () => new Response("KBS SQLite spike"),
};
