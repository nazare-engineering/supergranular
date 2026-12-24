// Compares the public storage interface with a plain SQLite table, and measures what history costs on disk.
//
//     pnpm build && node benchmarks/storage/plain-sqlite.mjs
//
// Both use WAL, synchronous = FULL, and one transaction per write. The plain table keeps no history.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStorage } from "../../packages/storage/dist/index.js";

const ENTRIES = 10_000;
const COMMITS = 1_000;
const RUNS = 3;
const SAMPLES = 100;

const encoder = new TextEncoder();
const key = (i) => encoder.encode(`item/${String(i).padStart(8, "0")}`);
// 128 bytes that differ for every seed.
const value = (seed) => {
  const half = createHash("sha512").update(String(seed)).digest();
  return Uint8Array.from([...half, ...half.toReversed()]);
};
const pick = (i) => (i * 7919) % ENTRIES;
const puts = (from, count, seed) =>
  Array.from({ length: count }, (_, i) => ({
    tag: "put",
    key: key(pick(from + i)),
    value: value(`${seed}/${i}`),
  }));
const all = Array.from({ length: ENTRIES }, (_, i) => ({
  tag: "put",
  key: key(i),
  value: value(i),
}));

const times = {};
async function time(name, side, body) {
  const start = performance.now();
  const result = await body();
  const elapsed = performance.now() - start;
  times[name] ??= { storage: [], plain: [] };
  times[name][side].push(elapsed);
  return result;
}

async function runStorage(path, run) {
  const storage = await openStorage({ path });
  let head = await storage.head();
  const commit = async (mutations) => {
    const outcome = await storage.commit({ expected: head, mutations });
    assert.equal(outcome.tag, "committed");
    const before = head;
    head = outcome.revision;
    return before;
  };
  await time("Load 10,000 entries", "storage", () => commit(all));
  const snapshot = await storage.snapshot();
  for (let i = 0; i < SAMPLES; i++) {
    const found = await time("Read 1 value", "storage", () =>
      snapshot.get(key(pick(i))),
    );
    assert.equal(found.length, 128);
    const count = await time(
      "Read 100 entries in order",
      "storage",
      async () => {
        let n = 0;
        const lower = { key: key(pick(i) % 9_000), inclusive: true };
        for await (const _ of snapshot.scan({ range: { lower }, limit: 100 }))
          n++;
        return n;
      },
    );
    assert.equal(count, 100);
  }
  snapshot.close();
  for (let i = 0; i < SAMPLES; i++) {
    const one = puts(i, 1, `one/${run}/${i}`);
    await time("Change 1 value", "storage", () => commit(one));
    const hundred = puts(i * 100, 100, `hundred/${run}/${i}`);
    const before = await time("Change 100 values", "storage", () =>
      commit(hundred),
    );
    const changes = await time(
      "List those 100 changes",
      "storage",
      async () => {
        let n = 0;
        for await (const _ of storage.diff(before, head)) n++;
        return n;
      },
    );
    assert.equal(changes, 100);
  }
  await storage.close();
}

async function runPlain(path, run) {
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; CREATE TABLE kv (key BLOB PRIMARY KEY, value BLOB NOT NULL) WITHOUT ROWID",
  );
  const put = db.prepare(
    "INSERT INTO kv VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  const get = db.prepare("SELECT value FROM kv WHERE key = ?");
  const scan = db.prepare(
    "SELECT key, value FROM kv WHERE key >= ? ORDER BY key LIMIT 100",
  );
  const write = (mutations) => {
    db.exec("BEGIN IMMEDIATE");
    for (const m of mutations) put.run(m.key, m.value);
    db.exec("COMMIT");
  };
  await time("Load 10,000 entries", "plain", () => write(all));
  for (let i = 0; i < SAMPLES; i++) {
    await time("Read 1 value", "plain", () => get.get(key(pick(i))));
    await time("Read 100 entries in order", "plain", () =>
      scan.all(key(pick(i) % 9_000)),
    );
  }
  for (let i = 0; i < SAMPLES; i++) {
    const one = puts(i, 1, `one/${run}/${i}`);
    await time("Change 1 value", "plain", () => write(one));
    const hundred = puts(i * 100, 100, `hundred/${run}/${i}`);
    await time("Change 100 values", "plain", () => write(hundred));
  }
  db.close();
}

/** File sizes after loading, and after `COMMITS` more commits of one value each. */
async function measureHistory(path) {
  let storage = await openStorage({ path });
  await storage.commit({ expected: await storage.head(), mutations: all });
  await storage.close(); // Moves everything into the main file.
  const loaded = statSync(path).size;
  storage = await openStorage({ path });
  let expected = await storage.head();
  for (let i = 0; i < COMMITS; i++) {
    const mutations = puts(i, 1, `history/${i}`);
    expected = (await storage.commit({ expected, mutations })).revision;
  }
  await storage.close();
  return [loaded, statSync(path).size];
}

const median = (list) =>
  list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)];
const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

const folder = mkdtempSync(join(tmpdir(), "supergranular-"));
try {
  for (let run = 0; run < RUNS; run++) {
    await runStorage(join(folder, `storage-${run}`), run);
    await runPlain(join(folder, `plain-${run}`), run);
  }
  const [loaded, after] = await measureHistory(join(folder, "history"));
  console.log(`${cpus()[0].model}, Node ${process.version}, ${RUNS} runs\n`);
  console.log(
    "| Median ms | Supergranular | Plain SQLite table |\n|---|---:|---:|",
  );
  for (const [name, { storage, plain }] of Object.entries(times))
    console.log(
      `| ${name} | ${median(storage).toFixed(3)} | ${plain.length ? median(plain).toFixed(3) : "—"} |`,
    );
  console.log(
    `\n10,000 entries: ${mb(loaded)}. After ${COMMITS} more commits of one value: ${mb(after)}, or ${((after - loaded) / COMMITS / 1000).toFixed(1)} KB per commit.`,
  );
} finally {
  rmSync(folder, { recursive: true, force: true });
}
