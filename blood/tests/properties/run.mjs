import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import {
  loadModule,
  openDatabase,
} from "../../../packages/storage/dist/node.js";
import { encodePayload } from "../../../packages/storage/dist/reference/payload.js";
import { createStorage } from "../../../packages/storage/dist/storage.js";
import { deletionMatrix } from "./matrix.mjs";
import { canonical, hex, ordered } from "./validate.mjs";

const tier = process.argv[2] ?? "local";
const runs = { local: 100, pr: 1000, nightly: 50000 };
assert.ok(Object.hasOwn(runs, tier));
const seed = Number(
  process.env.FC_SEED ?? (tier === "nightly" ? randomInt(2 ** 31) : 356),
);
const path = process.env.FC_PATH;
const sizes = [
  0, 1, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65, 336, 356, 512, 1024,
];
const scenario = fc.record({
  size: fc.oneof(fc.constantFrom(...sizes), fc.nat(600)),
  reverse: fc.boolean(),
  steps: fc.array(
    fc.record({
      op: fc.constantFrom(
        "prefix",
        "suffix",
        "cut",
        "boundary",
        "append",
        "prepend",
        "mixed",
        "duplicate",
        "clear",
        "payload",
      ),
      index: fc.nat(2048),
      count: fc.oneof(fc.constantFrom(...sizes.slice(0, 14)), fc.nat(70)),
      bytes: fc.uint8Array({ maxLength: 12 }),
    }),
    { minLength: 2, maxLength: 7 },
  ),
});

const encoder = new TextEncoder();
const key = (i) => encoder.encode(String(i).padStart(8, "0"));
const put = (key, value) => ({ tag: "put", key, value });
const del = ({ key }) => ({ tag: "delete", key });
const batch = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const encoded = (entries) =>
  entries.map(({ key, value }) => ({ key, value: encodePayload(value).value }));

function edits({ op, index, count, bytes }, entries, cuts, step) {
  const n = entries.length;
  const cut = cuts[index % cuts.length] ?? Math.floor(n / 2);
  switch (op) {
    case "prefix":
      return entries.slice(0, Math.max(0, n - count)).map(del);
    case "suffix":
      return entries.slice(count).map(del);
    case "cut":
      return (index % 2 ? entries.slice(0, cut) : entries.slice(cut)).map(del);
    case "boundary":
      return entries.slice(Math.max(0, cut - 1), cut + 1).map(del);
    case "append":
      return batch(count, (i) => put(key(10000 * (step + 1) + i), bytes));
    case "prepend":
      return batch(count, (i) => put(Uint8Array.of(10 - step, i), bytes));
    case "mixed":
      return batch(count, (i) => {
        const k = i === 0 ? bytes : key((index + i * 137) % 1024);
        return (index + i) % 3 === 0 ? del({ key: k }) : put(k, bytes);
      });
    case "duplicate":
      return [
        put(bytes, bytes),
        del({ key: bytes }),
        put(bytes, bytes),
        put(bytes, bytes),
      ];
    case "clear":
      return entries.map(del);
    case "payload":
      return [put(bytes, new Uint8Array(65535 + (index % 3)).fill(step))];
  }
}

async function check({ size, reverse, steps }, file = ":memory:") {
  const db = openDatabase(file);
  const store = createStorage(loadModule(), db);
  const read = (hash) =>
    db.sql.get("SELECT data FROM blocks WHERE hash = ?", hash);
  const state = new Map();
  let head = await store.head();
  let cuts = [];
  async function commit(mutations) {
    const result = await store.commit({ expected: head, mutations });
    assert.equal(result.tag, "committed");
    head = result.revision;
    for (const edit of mutations) {
      const id = hex(edit.key);
      if (edit.tag === "delete") state.delete(id);
      else state.set(id, { key: edit.key, value: edit.value });
    }
    const { root } = await store.revision(head);
    cuts = canonical(root, encoded(ordered(state)), read);
    return root;
  }
  try {
    const initial = batch(size, (i) => put(key(i), Uint8Array.of(i)));
    if (reverse) initial.reverse();
    const firstRoot = await commit(initial);
    const first = head;
    const original = new Map(state);
    for (const [i, step] of steps.entries()) {
      try {
        await commit(edits(step, ordered(state), cuts, i));
      } catch (error) {
        throw new Error(`step ${i} (${step.op}): ${error.message}`, {
          cause: error,
        });
      }
    }
    const expected = ordered(state);
    await store.collectGarbage({ keepLatest: 1, retain: [first] });
    assert.deepEqual((await store.revision(first)).root, firstRoot);
    canonical(firstRoot, encoded(ordered(original)), read);
    const root = (await store.revision(head)).root;
    canonical(root, encoded(expected), read);
    const snap = await store.snapshot();
    try {
      assert.deepEqual(await Array.fromAsync(snap.scan()), expected);
      assert.deepEqual(
        await Array.fromAsync(snap.scan({ reverse: true })),
        expected.toReversed(),
      );
    } finally {
      snap.close();
    }
    let previous;
    for await (const change of store.diff(first, head)) {
      const id = hex(change.key);
      if (previous !== undefined) assert.ok(previous < id, "unordered diff");
      previous = id;
      assert.deepEqual(original.get(id)?.value, change.before);
      assert.notDeepEqual(change.before, change.after);
      if (change.after)
        original.set(id, { key: change.key, value: change.after });
      else original.delete(id);
    }
    assert.deepEqual(ordered(original), expected);
    if (file !== ":memory:") {
      await store.close();
      const reopened = createStorage(loadModule(), openDatabase(file));
      try {
        assert.deepEqual(await reopened.head(), head);
        assert.deepEqual((await reopened.revision(head)).root, root);
        assert.deepEqual((await reopened.revision(first)).root, firstRoot);
      } finally {
        await reopened.close();
      }
    }
  } finally {
    await store.close();
  }
}

console.log(`Storage properties: ${tier}, seed ${seed}`);
function reportRuns() {
  return {
    onAllRunsComplete(result) {
      if (!result.failed) {
        console.log(`Passed ${result.numRuns} generated sequences`);
      } else if (result.counterexamplePath !== null) {
        console.error(
          `Replay: FC_SEED=${result.seed} FC_PATH='${result.counterexamplePath}' pnpm storage:properties ${tier}`,
        );
      }
    },
  };
}

await fc.assert(
  fc.asyncProperty(scenario, async (input) => check(input)),
  {
    seed,
    numRuns: path ? 1 : runs[tier],
    path,
    plugins: [reportRuns],
  },
);
if (path) process.exit(0);
const dir = mkdtempSync(join(tmpdir(), "storage-props-"));
try {
  const samples = await fc.sample(scenario, {
    seed,
    numRuns: tier === "nightly" ? 100 : 3,
  });
  for (const [i, input] of samples.entries()) {
    await check(input, join(dir, String(i)));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
deletionMatrix(tier);
