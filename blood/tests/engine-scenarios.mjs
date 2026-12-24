// Checks the Blood engine against packages/storage's TypeScript one, on any host. `open()` returns a
// store whose `openHead`, `commit`, `history` and `collectGarbage` return a failure as a string.
import { createStorageEngine } from "../../packages/storage/dist/reference/engine.js";
import { MemoryPersistence } from "../../packages/storage/dist/reference/persistence-memory.js";
import { EngineError } from "../../packages/storage/dist/wasm-engine.js";
import { randomizer } from "./tree-scenarios.mjs";

const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function same(actual, expected, what) {
  if (actual !== expected)
    throw new Error(`${what}: expected ${expected}, got ${actual}`);
}

/** Adds the four methods to a store from `WasmEngine`. */
export function withEngine(store, transaction) {
  const attempt = (body) => {
    try {
      return body();
    } catch (error) {
      if (error instanceof EngineError && !error.cause) return error.message;
      throw error;
    }
  };
  const write = (body) =>
    attempt(() => {
      let result;
      transaction(() => {
        result = body();
      });
      return result;
    });
  return {
    ...Object.fromEntries(
      ["createTables", "readRoot", "readBlock", "publish", "apply"]
        .concat(["get", "scan", "diff"])
        .map((name) => [name, (...args) => store[name](...args)]),
    ),
    openHead: (timestamp) => write(() => store.open(timestamp)),
    commit: (...args) => write(() => store.commit(...args)),
    history: (...args) => attempt(() => store.history(...args)),
    collectGarbage: (options) => write(() => store.collectGarbage(options)),
  };
}

async function collect(values) {
  const result = [];
  for await (const value of values) result.push(value);
  return result;
}

const showRevisions = (revisions) =>
  typeof revisions === "string"
    ? revisions
    : revisions
        .map(({ id, parent, root, timestamp, metadata }) =>
          [
            hex(id),
            parent ? hex(parent) : "none",
            hex(root),
            timestamp,
            metadata ? `metadata ${hex(metadata)}` : "none",
          ].join(" "),
        )
        .join("\n");

const showCounts = (result) =>
  typeof result === "string"
    ? result
    : [
        result.deletedBlocks,
        result.retainedBlocks,
        result.retainedRevisions,
        result.scannedBlocks,
      ].join(" ");

const key = (i) => Uint8Array.of(i >>> 8, i);

export const engineScenarios = {
  "engine: makes the same revisions as TypeScript": async ({
    open,
    reopen,
  }) => {
    let now = 1_000n;
    const reference = await createStorageEngine(new MemoryPersistence(), {
      clock: () => now,
    });
    let store = await open();
    const ids = [await store.openHead(now)];
    same(hex(ids[0]), hex(await reference.head()), "first revision");
    same(hex(await store.openHead(5n)), hex(ids[0]), "opening again");

    const random = randomizer(11);
    const commit = async (edits, metadata, what) => {
      now += 1n;
      const expected = ids.at(-1);
      const outcome = await reference.commit({
        expected,
        mutations: edits.map((edit) => ({
          ...edit,
          tag: edit.value ? "put" : "delete",
        })),
        ...(metadata ? { metadata } : {}),
      });
      const id = await store.commit(expected, edits, metadata, now);
      if (typeof id === "string") throw new Error(`${what}: ${id}`);
      same(hex(id), hex(outcome.revision), what);
      ids.push(id);
    };
    for (let i = 0; i < 30; i += 1) {
      const count = i === 0 ? 1500 : [0, 1, 3, 40][random(4)];
      const edits = Array.from({ length: count }, () => ({
        key: key(random(3000)),
        value:
          random(4) === 0
            ? undefined
            : new Uint8Array(random(30)).fill(random(256)),
      }));
      if (i % 9 === 1)
        edits.push({
          key: key(i),
          value: new Uint8Array(65_536 + i).fill(i),
        });
      const metadata = [undefined, new Uint8Array(), Uint8Array.of(i, 255)];
      await commit(edits, metadata[i % 3], `commit ${i}`);
      if (i === 15) store = await reopen();
    }

    const head = ids.at(-1);
    const compareHistory = async (what) =>
      same(
        showRevisions(await store.history(head)),
        showRevisions(await collect(reference.history(head))),
        what,
      );
    await compareHistory("history");
    same(
      showRevisions(await store.history(head, 3)),
      showRevisions((await collect(reference.history(head))).slice(0, 3)),
      "limited history",
    );
    same(await store.commit(ids[3], [], undefined, now), "conflict", "stale");

    for (const options of [
      {},
      { keepLatest: 7, retain: [ids[4], ids[9]] },
      { keepLatest: 7 },
      { keepLatest: 1 },
    ]) {
      const what = `collect ${options.keepLatest} ${options.retain?.length}`;
      same(
        showCounts(await store.collectGarbage(options)),
        showCounts(await reference.collectGarbage(options)),
        what,
      );
      await compareHistory(`history after ${what}`);
    }
    for (const missing of [ids[4], new Uint8Array(32)]) {
      same(await store.history(missing), "revision-not-found", "history");
      same(
        await store.collectGarbage({ retain: [missing] }),
        "revision-not-found",
        "retain",
      );
    }
    await commit([{ key: key(1), value: key(2) }], undefined, "last commit");
    await reference.close();
  },

  "engine: collects thousands of blocks": async ({ open }) => {
    const store = await open();
    let head = await store.openHead(1n);
    const wide = (i) => Uint8Array.of(i >>> 16, i >>> 8, i);
    for (const seed of [1, 2]) {
      const edits = Array.from({ length: 60_000 }, (_, i) => ({
        key: wide(i),
        value: Uint8Array.of(seed),
      }));
      head = await store.commit(head, edits, undefined, BigInt(seed));
      if (typeof head === "string") throw new Error(head);
    }
    const all = await store.collectGarbage();
    same(all.deletedBlocks, 0, "blocks deleted when keeping everything");
    const last = await store.collectGarbage({ keepLatest: 1 });
    if (last.deletedBlocks < 1000) throw new Error("too few blocks to test");
    same(last.scannedBlocks, all.retainedBlocks, "blocks before");
    const after = await store.collectGarbage();
    same(after.scannedBlocks, last.retainedBlocks, "blocks after");
    const [{ root }] = await store.history(head, 1);
    same(hex(await store.get(root, wide(59_999))), "02", "last value");
  },

  "engine: keeps pinned trees but not their revisions": async ({ open }) => {
    const store = await open();
    const large = new Uint8Array(70_000).fill(3);
    const first = await store.openHead(1n);
    const old = await store.commit(
      first,
      [
        { key: key(1), value: large },
        { key: key(2), value: key(2) },
      ],
      undefined,
      2n,
    );
    const [{ root }] = await store.history(old, 1);
    await store.commit(old, [{ key: key(1) }], undefined, 3n);
    await store.collectGarbage({ keepLatest: 1, pinned: [root] });
    same(await store.history(old, 1), "revision-not-found", "old revision");
    same(hex(await store.get(root, key(1))), hex(large), "pinned payload");
    same(hex(await store.get(root, key(2))), hex(key(2)), "pinned value");
    // The old leaf and its payload.
    same(
      showCounts(await store.collectGarbage({ keepLatest: 1 })),
      "2 2 1 4",
      "unpinned",
    );
    let failure;
    try {
      failure = await store.get(root, key(2));
    } catch (error) {
      failure = error;
    }
    if (!(failure instanceof Error))
      throw new Error("read a tree that was collected");
  },
};
