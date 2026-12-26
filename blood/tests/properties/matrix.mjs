import assert from "node:assert/strict";
import {
  loadModule,
  openDatabase,
} from "../../../packages/storage/dist/node.js";
import { buildTree } from "../../../packages/storage/dist/reference/prolly.js";
import { WasmEngine } from "../../../packages/storage/dist/wasm-engine.js";
import { hex } from "./validate.mjs";

export function deletionMatrix(tier) {
  const db = openDatabase(":memory:");
  try {
    const engine = new WasmEngine(loadModule(), db.sql, db.transaction);
    engine.createTables();
    const inputs = Array.from({ length: 1024 }, (_, i) => ({
      key: new TextEncoder().encode(String(i).padStart(8, "0")),
      value: Uint8Array.of(1),
    }));
    const deletes = inputs.map(({ key }) => ({ key }));
    const encoded = inputs.map(({ key }) => ({
      key,
      value: Uint8Array.of(0, 1),
    }));
    // Exercise the same state via unrelated construction histories.
    const expected = buildTree(encoded).root;
    const single = engine.apply("ordered", null, inputs);
    assert.deepEqual(single, expected);
    let split = null;
    for (let i = inputs.length; i > 0; i -= 33) {
      split = engine.apply(
        "split",
        split,
        inputs.slice(Math.max(0, i - 33), i).reverse(),
      );
      assert.deepEqual(
        split,
        buildTree(encoded.slice(Math.max(0, i - 33))).root,
      );
    }
    assert.deepEqual(split, single);
    const unchanged = engine.apply("split", split, [inputs[0], inputs[999]]);
    assert.deepEqual(unchanged, single);
    const extra = Uint8Array.of(255);
    const grown = engine.apply("split", unchanged, [
      { key: extra, value: extra },
    ]);
    assert.deepEqual(engine.apply("split", grown, [{ key: extra }]), single);

    const sizes =
      tier === "nightly"
        ? inputs.map((_, i) => i + 1)
        : tier === "pr"
          ? Array.from({ length: 193 }, (_, i) => 260 + i)
          : [16, 64, 337, 341, 346, 351, 355, 356, 357, 1024];
    let base = null,
      current = null,
      count = 0;
    for (const n of sizes) {
      base = engine.apply("base", base, inputs.slice(0, n));
      assert.equal(hex(base), hex(buildTree(encoded.slice(0, n)).root));
      for (let keep = 0; keep <= Math.min(n, 64); keep++) {
        for (const prefix of [true, false]) {
          // Reset only the scratch root to the same immutable base.
          assert.equal(engine.publish("case", current, base, []), "ok");
          current = engine.apply(
            "case",
            base,
            prefix ? deletes.slice(0, n - keep) : deletes.slice(keep, n),
          );
          const remaining = prefix
            ? encoded.slice(n - keep, n)
            : encoded.slice(0, keep);
          assert.equal(
            hex(current),
            hex(buildTree(remaining).root),
            `n=${n}, keep=${keep}, delete ${prefix ? "prefix" : "suffix"}`,
          );
          count++;
        }
      }
    }
    console.log(`Deletion matrix passed ${count} cases`);
  } finally {
    db.close();
  }
}
