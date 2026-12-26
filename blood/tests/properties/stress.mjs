// Keep the million-key fixture separate so the generator can release its heap.
import assert from "node:assert/strict";
import {
  loadModule,
  openDatabase,
} from "../../../packages/storage/dist/node.js";
import { WasmEngine } from "../../../packages/storage/dist/wasm-engine.js";
import { canonical } from "./validate.mjs";

const db = openDatabase(":memory:");
try {
  const engine = new WasmEngine(loadModule(), db.sql, db.transaction);
  engine.createTables();
  const value = Uint8Array.of(1);
  const encoded = Uint8Array.of(0, 1);
  const keys = new Uint8Array(4_000_000);
  const view = new DataView(keys.buffer);
  const entries = Array.from({ length: 1_000_000 }, (_, i) => {
    view.setUint32(i * 4, i);
    return { key: keys.subarray(i * 4, i * 4 + 4), value: encoded };
  });
  const read = (hash) => engine.readBlock(hash);
  let root = null;
  for (let start = 0; start < entries.length; start += 50000) {
    root = engine.apply(
      "stress",
      root,
      entries.slice(start, start + 50000).map(({ key }) => ({ key, value })),
    );
    assert.ok(root instanceof Uint8Array);
  }
  canonical(root, entries, read);
  const stop = entries.length - 20;
  for (let start = 0; start < stop; start += 50000) {
    root = engine.apply(
      "stress",
      root,
      entries
        .slice(start, Math.min(stop, start + 50000))
        .map(({ key }) => ({ key })),
    );
    assert.ok(root instanceof Uint8Array);
  }
  canonical(root, entries.slice(stop), read);
  console.log("Million-key growth and collapse passed");
} finally {
  db.close();
}
