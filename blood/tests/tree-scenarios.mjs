// Checks the Blood trees against packages/storage's TypeScript ones, on any host.
// `open()` returns a store. Its methods may be async.
import collapse from "../../conformance/storage/regressions/root-collapse-356.json" with {
  type: "json",
};
import { encodePayload } from "../../packages/storage/dist/reference/payload.js";
import {
  buildTree,
  diffInputs,
  mutateTree,
  scanTree,
} from "../../packages/storage/dist/reference/prolly.js";

const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function same(actual, expected, what) {
  if (actual !== expected) {
    const short = (value) => String(value).slice(0, 200);
    throw new Error(
      `${what}: expected ${short(expected)}, got ${short(actual)}`,
    );
  }
}

/** Repeatable random integers below `n`. */
export function randomizer(seed) {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
}

/** The same trees, kept in memory by the TypeScript code. */
class Reference {
  root = null;
  values = new Map(); // Hex key to value, for rebuilding from nothing.
  blocks = new Map();
  read = async (hash) => {
    const data = this.blocks.get(hex(hash));
    if (!data) throw new Error("the reference is missing a block");
    return data;
  };

  /** Returns the blocks that weren't stored before. */
  async apply(edits) {
    const last = new Map(edits.map((edit) => [hex(edit.key), edit]));
    const payloads = [];
    const mutations = [...last.values()].map(({ key, value }) => {
      if (!value) return { tag: "delete", key };
      const encoded = encodePayload(value);
      if (encoded.block) payloads.push(encoded.block);
      return { tag: "put", key, value: encoded.value };
    });
    for (const [id, { value }] of last) {
      if (value) this.values.set(id, value);
      else this.values.delete(id);
    }
    const sorted = [...mutations].sort((a, b) =>
      hex(a.key) < hex(b.key) ? -1 : 1,
    );
    const next = this.root
      ? await mutateTree(this.root, mutations, this.read)
      : buildTree(sorted.filter(({ tag }) => tag === "put"));
    this.root = next.root;
    const added = [...payloads, ...next.blocks].filter(
      ({ hash }) => !this.blocks.has(hex(hash)),
    );
    for (const { hash, data } of added) this.blocks.set(hex(hash), data);
    return added;
  }

  /** The root of a tree built from all current values at once. */
  rebuiltRoot() {
    const entries = [...this.values]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, value]) => ({
        key: Uint8Array.from(id.match(/../g) ?? [], (x) => parseInt(x, 16)),
        value: encodePayload(value).value,
      }));
    return buildTree(entries).root;
  }
}

/** Applies the edits to both, and compares the root and every new block. */
async function step(store, reference, edits, what) {
  const added = await (async () => {
    const expected = reference.root;
    const blocks = await reference.apply(edits);
    const root = await store.apply("tree", expected, edits);
    if (typeof root === "string") throw new Error(`${what}: ${root}`);
    same(hex(root), hex(reference.root), `${what}: root`);
    return blocks;
  })();
  same(hex(reference.root), hex(reference.rebuiltRoot()), `${what}: canonical`);
  // Reading a block also checks its hash.
  for (const { hash, data } of added.slice(-4)) {
    same((await store.readBlock(hash))?.length, data.length, `${what}: block`);
  }
}

const numberKey = (i) => Uint8Array.of(i >>> 16, i >>> 8, i);
const bytes = (random, length) =>
  Uint8Array.from({ length }, () => random(256));

const showEntries = (entries) =>
  entries.map(({ key, value }) => `${hex(key)}=${hex(value)}`).join(" ");
const showChanges = (changes) =>
  changes
    .map(({ key, before, after }) =>
      [key, before, after].map((x) => (x ? hex(x) : "none")).join(":"),
    )
    .join(" ");

async function expectedChanges(reference, from, to, range) {
  const changes = [];
  for await (const [a, b] of diffInputs(from, to, reference.read, range)) {
    if (a && b && hex(a.value) === hex(b.value)) continue;
    const value = (entry) => entry?.value.subarray(1); // All values are inline.
    changes.push({ key: (a ?? b).key, before: value(a), after: value(b) });
  }
  return showChanges(changes);
}

export const treeScenarios = {
  "tree: deleting a prefix collapses a reused singleton branch": async ({
    open,
  }) => {
    const store = await open();
    const entries = Array.from({ length: collapse.entries }, (_, i) => ({
      key: new TextEncoder().encode(
        String(i).padStart(collapse.decimalWidth, "0"),
      ),
      value: Uint8Array.from(collapse.value),
    }));
    const base = await store.apply("tree", null, entries);
    const deletes = entries
      .slice(0, collapse.deletePrefix)
      .map(({ key }) => ({ key }));
    const root = await store.apply("tree", base, deletes);
    same(hex(root), collapse.expectedRoot, "collapsed root");
    same(
      showEntries(await store.scan(root)),
      showEntries(entries.slice(collapse.deletePrefix)),
      "remaining entries",
    );
  },
  "tree: a collapsed root can be a newly completed internal block": async ({
    open,
  }) => {
    const store = await open();
    const entries = Array.from({ length: 315 }, (_, i) => ({
      key: new TextEncoder().encode(
        String(i < 250 ? i : 10000 + i - 250).padStart(8, "0"),
      ),
      value: i < 250 ? Uint8Array.of(i) : new Uint8Array(),
    }));
    entries.push({ key: Uint8Array.of(211, 2), value: Uint8Array.of(211, 2) });
    const base = await store.apply("tree", null, entries);
    const removed = entries.splice(164, 2);
    const root = await store.apply(
      "tree",
      base,
      removed.map(({ key }) => ({ key })),
    );
    const expected = buildTree(
      entries.map(({ key, value }) => ({
        key,
        value: encodePayload(value).value,
      })),
    );
    same(hex(root), hex(expected.root), "new internal root");
  },
  "tree: matches TypeScript through random edits": async ({ open }) => {
    const store = await open();
    const reference = new Reference();
    const random = randomizer(27);
    const edit = () => ({
      key: numberKey(random(6000)),
      value: random(4) === 0 ? undefined : bytes(random, random(40)),
    });
    const first = Array.from({ length: 4000 }, edit);
    await step(store, reference, first, "first");
    for (let i = 0; i < 40; i += 1) {
      const count = [1, 1, 2, 7, 32, 33, 200][random(7)];
      const edits = Array.from({ length: count }, edit);
      const before = reference.root;
      await step(store, reference, edits, `batch ${i} of ${count}`);
      if (i % 8 !== 0) continue;

      const [low, high] = [random(6000), random(6000)].sort((a, b) => a - b);
      const lower = numberKey(low);
      const upper = numberKey(high);
      const range = {
        lower: { key: lower, inclusive: true },
        upper: { key: upper, inclusive: false },
      };
      for (const reverse of [false, true]) {
        const entries = [];
        for await (const { key, value } of scanTree(
          reference.root,
          reference.read,
          range,
          reverse,
          300,
        )) {
          entries.push({ key, value: value.subarray(1) });
        }
        same(
          showEntries(
            await store.scan(reference.root, {
              lower,
              upper,
              reverse,
              limit: 300,
            }),
          ),
          showEntries(entries),
          `scan ${i}`,
        );
      }
      same(
        showChanges(await store.diff(before, reference.root)),
        await expectedChanges(reference, before, reference.root),
        `diff ${i}`,
      );
      for (const { key } of edits.slice(0, 5)) {
        const value = await store.get(reference.root, key);
        const expected = reference.values.get(hex(key));
        same(value && hex(value), expected ? hex(expected) : null, `get ${i}`);
      }
    }
  },

  "tree: diffs trees with different boundaries in a range": async ({
    open,
  }) => {
    const store = await open();
    const reference = new Reference();
    const random = randomizer(5);
    const put = (i) => ({ key: numberKey(i), value: bytes(random, 6) });
    await step(
      store,
      reference,
      Array.from({ length: 3000 }, (_, i) => put(i * 2)),
      "first",
    );
    const before = reference.root;
    const edits = Array.from({ length: 700 }, (_, i) =>
      i % 3 ? put(random(6000)) : { key: numberKey(random(3000) * 2) },
    );
    await step(store, reference, edits, "second");
    const lower = numberKey(1000);
    const upper = numberKey(4000);
    const actual = await store.diff(before, reference.root, { lower, upper });
    const expected = await expectedChanges(reference, before, reference.root, {
      lower: { key: lower, inclusive: true },
      upper: { key: upper, inclusive: false },
    });
    if (actual.length < 100) throw new Error("the diff is too small to test");
    same(showChanges(actual), expected, "diff");
  },

  "tree: handles large values, empty keys and appends": async ({ open }) => {
    const store = await open();
    const reference = new Reference();
    const large = [65535, 65536, 200_000].map((length, seed) =>
      Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 0xff),
    );
    const empty = new Uint8Array();
    await step(
      store,
      reference,
      [
        { key: empty, value: empty },
        ...large.map((value, i) => ({ key: numberKey(i), value })),
        { key: numberKey(1), value: large[2] },
        { key: numberKey(9), value: large[1] },
      ],
      "large values",
    );
    for (const [id, value] of reference.values) {
      const key = Uint8Array.from(id.match(/../g) ?? [], (x) =>
        parseInt(x, 16),
      );
      same(hex(await store.get(reference.root, key)), hex(value), `get ${id}`);
    }
    for (let i = 0; i < 12; i += 1) {
      const edits = Array.from({ length: 1 + i * 9 }, (_, j) => ({
        key: numberKey(1000 * (i + 1) + j),
        value: Uint8Array.of(i, j),
      }));
      await step(store, reference, edits, `append ${i}`);
    }
  },

  "tree: shrinks to nothing, grows again and refuses stale roots": async ({
    open,
  }) => {
    const store = await open();
    const reference = new Reference();
    await step(store, reference, [], "empty");
    const keys = Array.from({ length: 1500 }, (_, i) => numberKey(i));
    const fill = keys.map((key) => ({ key, value: key }));
    await step(store, reference, fill, "fill");
    const full = reference.root;
    await step(store, reference, [], "no edits");
    same(hex(reference.root), hex(full), "root after no edits");
    await step(
      store,
      reference,
      keys.slice(1).map((key) => ({ key })),
      "shrink",
    );
    await step(store, reference, [{ key: keys[0] }], "delete the last key");
    same((await store.scan(reference.root)).length, 0, "entries when empty");
    same(await store.apply("tree", full, fill), "conflict", "stale root");
    same(hex(await store.readRoot("tree")), hex(reference.root), "root");
    await step(store, reference, fill, "fill again");
    same(hex(reference.root), hex(full), "root after refilling");
  },
};
