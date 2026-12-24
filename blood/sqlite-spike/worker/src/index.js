import { DurableObject } from "cloudflare:workers";
import { openStorage } from "../../../../packages/storage/dist/cloudflare.js";
import { openDatabase } from "../../../../packages/storage/dist/cloudflare-database.js";
import { WasmEngine } from "../../../../packages/storage/dist/wasm-engine.js";
import module from "../../../../packages/storage/wasm/storage.wasm";
import { withEngine } from "../../engine-scenarios.mjs";

/** One Supergranular store. Blood runs as Wasm inside the object and uses its built-in SQLite. */
export class SupergranularStore extends DurableObject {
  #store;

  constructor(ctx, env) {
    super(ctx, env);
    const { sql, transaction } = openDatabase(ctx.storage);
    this.#store = withEngine(
      new WasmEngine(module, sql, transaction),
      transaction,
    );
    this.#store.createTables();
  }

  /** The `Storage` interface, for code inside the object. */
  openStorage(options) {
    return openStorage(this.ctx.storage, options);
  }

  openHead(timestamp) {
    return this.#store.openHead(timestamp);
  }

  commit(expected, edits, metadata, timestamp) {
    return this.#store.commit(expected, edits, metadata, timestamp);
  }

  history(from, limit) {
    return this.#store.history(from, limit);
  }

  collectGarbage(options) {
    return this.#store.collectGarbage(options);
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
  fetch: () => new Response("Supergranular SQLite spike"),
};
