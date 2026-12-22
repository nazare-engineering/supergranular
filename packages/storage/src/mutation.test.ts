import assert from "node:assert/strict";
import test from "node:test";
import { decodeTreeNode } from "./binary.js";
import { bytesToHex } from "./bytes.js";
import { buildTree, mutateTree } from "./prolly.js";
import type { Mutation } from "./types.js";

const key = (i: number) => Uint8Array.of(i >>> 8, i & 255);

test("mixed batches, repeated keys, edge inserts and removals match canonical roots", async () => {
  const state = new Map<number, Uint8Array>();
  for (let i = 2; i < 10000; i += 2) state.set(i, key(i));
  const rebuild = () =>
    buildTree(
      [...state]
        .sort(([a], [b]) => a - b)
        .map(([i, value]) => ({ key: key(i), value })),
    );
  const initial = rebuild();
  const blocks = new Map(
    initial.blocks.map((b) => [bytesToHex(b.hash), b.data]),
  );
  const read = async (hash: Uint8Array) => {
    const data = blocks.get(bytesToHex(hash));
    assert.ok(data);
    return data;
  };
  let root = initial.root;
  async function apply(edits: readonly Mutation[]) {
    const next = await mutateTree(root, edits, read);
    for (const m of edits) {
      const i = (m.key[0] ?? 0) * 256 + (m.key[1] ?? 0);
      if (m.tag === "delete") state.delete(i);
      else state.set(i, m.value);
    }
    assert.deepEqual(next.root, rebuild().root);
    for (const b of next.blocks) blocks.set(bytesToHex(b.hash), b.data);
    root = next.root;
  }
  await apply([
    { tag: "put", key: key(0), value: key(0) },
    { tag: "put", key: key(65535), value: key(1) },
  ]);
  let seed = 27;
  for (let n = 0; n < 36; n++) {
    const edits: Mutation[] = [];
    for (let j = 0; j < 65; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const i = seed % 12000;
      edits.push(
        seed >>> 30 === 0
          ? { tag: "delete", key: key(i) }
          : { tag: "put", key: key(i), value: key(seed >>> 16) },
      );
      if (j % 8 === 0) edits.push({ tag: "delete", key: key(i) });
    }
    await apply(edits);
  }
  await apply(
    [...state.keys()]
      .filter((i) => i !== 0)
      .map((i) => ({ tag: "delete", key: key(i) })),
  );
  await apply([{ tag: "delete", key: key(0) }]);
  await apply([{ tag: "put", key: key(1), value: key(10) }]);
});

test("boundary-preserving deletions read only the affected path", async () => {
  const entries = Array.from({ length: 10000 }, (_, i) => ({
    key: key(i * 2),
    value: key(i),
  }));
  const initial = buildTree(entries);
  const blocks = new Map(
    initial.blocks.map((b) => [bytesToHex(b.hash), b.data]),
  );
  const seen: string[] = [];
  const read = async (hash: Uint8Array) => {
    const id = bytesToHex(hash);
    seen.push(id);
    const data = blocks.get(id);
    assert.ok(data);
    return data;
  };
  let node = decodeTreeNode(await read(initial.root));
  while (node.tag === "internal") {
    const right = node.children.at(-1);
    assert.ok(right);
    node = decodeTreeNode(await read(right.hash));
  }
  assert.ok(node.entries.length >= 2);
  const first = node.entries[0];
  assert.ok(first);
  const path = seen.splice(0);
  const result = await mutateTree(
    initial.root,
    [{ tag: "delete", key: first.key }],
    read,
  );
  assert.deepEqual(seen, path);
  assert.deepEqual(
    result.root,
    buildTree(
      entries.filter((e) => bytesToHex(e.key) !== bytesToHex(first.key)),
    ).root,
  );
});

test("mixed sparse mutation skips unrelated value blocks", async () => {
  const initial = buildTree(
    Array.from({ length: 10000 }, (_, i) => ({
      key: key(i * 2),
      value: key(i),
    })),
  );
  const blocks = new Map(
    initial.blocks.map((b) => [bytesToHex(b.hash), b.data]),
  );
  let reads = 0;
  const edits: Mutation[] = [
    { tag: "put", key: key(431), value: key(1) },
    { tag: "delete", key: key(19002) },
    { tag: "put", key: key(19006), value: key(12) },
  ];
  const next = await mutateTree(initial.root, edits, async (hash) => {
    reads++;
    const data = blocks.get(bytesToHex(hash));
    assert.ok(data);
    return data;
  });
  assert.ok(
    reads < initial.blocks.length / 2,
    `read ${reads} of ${initial.blocks.length} blocks`,
  );
  assert.ok(next.blocks.length < initial.blocks.length / 2);
});
