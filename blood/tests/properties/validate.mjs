// Walk persisted blocks without using the engine's traversal or chunker.
import assert from "node:assert/strict";
import { decodeTreeNode } from "../../../packages/storage/dist/reference/binary.js";
import { hashBlock } from "../../../packages/storage/dist/reference/hash.js";
import {
  decodePayload,
  payloadHash,
} from "../../../packages/storage/dist/reference/payload.js";
import { buildTree } from "../../../packages/storage/dist/reference/prolly.js";

export const hex = (bytes) => Buffer.from(bytes).toString("hex");
const compare = Buffer.compare;
export const ordered = (state) =>
  [...state.values()].sort((a, b) => compare(a.key, b.key));

function boundary(key, count, leaf) {
  if (count < (leaf ? 16 : 8)) return false;
  if (count >= (leaf ? 64 : 32)) return true;
  let fingerprint = 2166136261;
  for (const byte of key) fingerprint = Math.imul(fingerprint ^ byte, 16777619);
  return (fingerprint & (leaf ? 31 : 15)) === 0;
}

export function validate(root, read) {
  let depth, previous;
  const cuts = [];
  let count = 0;
  function block(hash) {
    const data = read(hash);
    assert.ok(data, `missing block ${hex(hash)}`);
    assert.equal(hex(hashBlock(data)), hex(hash), "invalid block hash");
    return data;
  }
  function visit(hash, level, final) {
    const node = decodeTreeNode(block(hash));
    const leaf = node.tag === "leaf";
    const items = leaf ? node.entries : node.children;
    if (!level && !leaf) assert.ok(items.length >= 2, "singleton root");
    if (level) assert.ok(items.length, "empty non-root block");
    if (leaf) {
      depth ??= level;
      assert.equal(depth, level, "unequal leaf depths");
    }
    let max;
    for (const [i, item] of items.entries()) {
      const last = i + 1 === items.length;
      if (leaf) {
        max = item.key;
        if (previous) assert.ok(compare(previous, max) < 0, "unordered leaves");
        previous = max;
        count++;
        const payload = payloadHash(item.value);
        if (payload) decodePayload(block(payload));
      } else {
        max = visit(item.hash, level + 1, final && last);
        assert.equal(compare(max, item.maxKey), 0, "routing maximum");
      }
      if (!last || !final)
        assert.equal(
          boundary(max, i + 1, leaf),
          last,
          `noncanonical cut at level ${level}, key ${hex(max)}`,
        );
    }
    if (!final) cuts.push(count);
    return max;
  }
  visit(root, 0, true);
  return cuts;
}

export function canonical(root, entries, read) {
  const expected = buildTree(entries);
  try {
    const actual = validate(root, read);
    assert.equal(
      hex(root),
      hex(expected.root),
      "incremental root differs from full build",
    );
    return actual;
  } catch (error) {
    const blocks = new Map(expected.blocks.map((b) => [hex(b.hash), b.data]));
    let a = root,
      b = expected.root;
    const path = [];
    while (hex(a) !== hex(b)) {
      const data = read(a);
      if (!data) break;
      const x = decodeTreeNode(data),
        y = decodeTreeNode(blocks.get(hex(b)));
      const info = (n) =>
        n.tag === "leaf"
          ? `leaf(${n.entries.length})`
          : `branch(${n.children.length})`;
      path.push(`${info(x)} vs ${info(y)}`);
      if (x.tag !== "internal" || y.tag !== "internal") break;
      const i = x.children.findIndex(
        (c, i) => !y.children[i] || hex(c.hash) !== hex(y.children[i].hash),
      );
      if (i < 0 || !y.children[i]) break;
      path.push(`child ${i}`);
      a = x.children[i].hash;
      b = y.children[i].hash;
    }
    throw new Error(
      `actual ${hex(root)}, expected ${hex(expected.root)}. First divergence: ${path.join(" / ")}. ${error.message}`,
      { cause: error },
    );
  }
}
