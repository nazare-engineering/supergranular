// Checks supergranular-core.wasm against the portable vectors and the TypeScript reference.
// Needs `pnpm build` and a supergranular-core.wasm from CI or scripts/blood/build-wasm.sh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compareBytes } from "../../packages/storage/dist/bytes.js";
import { encodeLeaf } from "../../packages/storage/dist/reference/binary.js";
import { hashBlock } from "../../packages/storage/dist/reference/hash.js";
import { loadCore } from "./host.mjs";

const wasm = await readFile(
  process.env.SUPERGRANULAR_CORE_WASM ??
    new URL("dist/supergranular-core.wasm", import.meta.url),
);
const { vectors } = JSON.parse(
  await readFile(
    new URL("../../conformance/storage/v2.json", import.meta.url),
    "utf8",
  ),
);
const core = await loadCore(wasm);
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const utf8 = (text) => new TextEncoder().encode(text);

test("needs nothing from the host", () => {
  assert.deepEqual(
    WebAssembly.Module.imports(new WebAssembly.Module(wasm)),
    [],
  );
});

test("hashes every portable vector", () => {
  for (const [name, vector] of Object.entries(vectors)) {
    if (vector.data === undefined) continue;
    const hash = core.hashBlock(Buffer.from(vector.data, "hex"));
    assert.equal(hex(hash), vector.hash, name);
  }
  const { length, repeatByte, hash } = vectors.payload;
  const payload = Buffer.concat([
    Buffer.from("5347520204", "hex"),
    Buffer.alloc(length, repeatByte),
  ]);
  assert.equal(hex(core.hashBlock(payload)), hash, "payload");
});

test("encodes the portable leaf vectors", () => {
  assert.equal(hex(core.encodeLeaf([])), vectors.emptyLeaf.data);
  const entry = { key: utf8("a"), value: Uint8Array.of(0, 0x62) };
  assert.equal(hex(core.encodeLeaf([entry])), vectors.singleEntryLeaf.data);
});

test("hashes like TypeScript across SHA-256 block boundaries", () => {
  for (let length = 0; length <= 200; length += 1) {
    const data = randomBytes(length);
    assert.equal(hex(core.hashBlock(data)), hex(hashBlock(data)), hex(data));
  }
});

test("encodes random leaves like TypeScript", () => {
  for (let round = 0; round < 200; round += 1) {
    const keys = new Map();
    for (let index = 0; index < round % 65; index += 1) {
      const key = new Uint8Array(randomBytes(index % 12));
      keys.set(hex(key), key);
    }
    const entries = [...keys.values()].sort(compareBytes).map((key, index) => ({
      key,
      value: new Uint8Array(randomBytes(index * 7)),
    }));
    assert.equal(hex(core.encodeLeaf(entries)), hex(encodeLeaf(entries)));
  }
});

test("refuses unordered and duplicate keys", () => {
  const entry = (key) => ({ key: utf8(key), value: Uint8Array.of(0) });
  for (const keys of [
    ["b", "a"],
    ["a", "a"],
    ["ab", "a"],
  ]) {
    assert.throws(() => core.encodeLeaf(keys.map(entry)), /strictly ordered/);
  }
});
