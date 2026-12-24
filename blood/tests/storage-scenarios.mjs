// Compares the Blood engine with the TypeScript one, through the public `Storage` interface.
import { createStorageEngine } from "../../packages/storage/dist/reference/engine.js";
import { MemoryPersistence } from "../../packages/storage/dist/reference/persistence-memory.js";
import { randomizer } from "./tree-scenarios.mjs";

const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function show(values) {
  const lines = [];
  for await (const value of values) {
    const fields = ["tag", "key", "value", "before", "after"];
    lines.push(
      fields
        .map((name) => value[name])
        .map((x) => (x instanceof Uint8Array ? hex(x) : x))
        .join(" "),
    );
  }
  return lines;
}

function same(actual, expected, what) {
  if (actual.length !== expected.length)
    throw new Error(
      `${what}: expected ${expected.length} lines, got ${actual.length}`,
    );
  const i = expected.findIndex((line, j) => line !== actual[j]);
  if (i >= 0) throw new Error(`${what}: line ${i} differs`);
}

/** `storage` must be new. Closes it. */
export async function matchesTypeScript(storage) {
  const reference = await createStorageEngine(new MemoryPersistence());
  const random = randomizer(3);
  const key = () =>
    Uint8Array.from({ length: random(4) }, () => [0, 1, 128, 255][random(4)]);
  const commit = async (count) => {
    const mutations = Array.from({ length: count }, () => ({
      tag: random(5) === 0 ? "delete" : "put",
      key: key(),
      // Large enough that scans need several pages.
      value: new Uint8Array(random(40) === 0 ? 70_000 : random(4000)).fill(
        random(256),
      ),
    }));
    const results = [];
    for (const s of [storage, reference]) {
      const outcome = await s.commit({ expected: await s.head(), mutations });
      if (outcome.tag !== "committed") throw new Error(outcome.tag);
      results.push(outcome.revision);
    }
    return results;
  };

  const before = await commit(150);
  const snapshots = [
    await storage.snapshot(before[0]),
    await reference.snapshot(before[1]),
  ];
  const after = await commit(40);
  const last = await commit(5);

  const bound = () =>
    random(4) === 0 ? undefined : { key: key(), inclusive: random(2) === 0 };
  const compareScans = async (what) => {
    for (let i = 0; i < 40; i += 1) {
      const options = {
        range: { lower: bound(), upper: bound() },
        reverse: random(2) === 0,
        ...(random(2) === 0 ? { limit: random(60) } : {}),
      };
      const results = [];
      for (const snapshot of snapshots) {
        try {
          results.push(await show(snapshot.scan(options)));
        } catch (error) {
          results.push([error.storageError?.tag ?? String(error)]);
        }
      }
      same(results[0], results[1], `${what} ${i}`);
    }
    for (const reverse of [false, true])
      same(
        await show(snapshots[0].scan({ reverse })),
        await show(snapshots[1].scan({ reverse })),
        `${what}, everything`,
      );
  };
  await compareScans("scan");

  for (const range of [
    undefined,
    { upper: { key: Uint8Array.of(128), inclusive: true } },
    { lower: { key: Uint8Array.of(1), inclusive: false } },
    { upper: { key: new Uint8Array(), inclusive: false } },
  ])
    same(
      await show(storage.diff(before[0], after[0], range)),
      await show(reference.diff(before[1], after[1], range)),
      "diff",
    );

  // The open snapshots must outlive their revisions.
  for (const s of [storage, reference])
    await s.collectGarbage({ keepLatest: 1 });
  await compareScans("scan after garbage collection");
  let tag;
  await storage.revision(before[0]).catch((error) => {
    tag = error.storageError?.tag;
  });
  if (tag !== "revision-not-found") throw new Error(`old revision: ${tag}`);
  snapshots[0].close();
  await storage.collectGarbage({ keepLatest: 1 });
  const current = await storage.snapshot(last[0]);
  same(
    await show(current.scan()),
    await show((await reference.snapshot()).scan()),
    "current data",
  );
  await storage.close();
  await reference.close();
}
