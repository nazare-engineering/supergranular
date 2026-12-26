// pnpm build && node benchmarks/storage/audit.mjs
// Host counters include SQL service calls on snapshots, excluding connection setup and transaction control.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { loadModule, openDatabase } from "../../packages/storage/dist/node.js";
import { createStorage } from "../../packages/storage/dist/storage.js";

const dir = await mkdtemp(join(tmpdir(), "storage-audit-"));
const key = (i) => new TextEncoder().encode(String(i).padStart(8, "0"));
const put = (i, value) => ({ tag: "put", key: key(i), value });
const rows = [];
let calls = 0,
  blockReads = 0,
  sqlBytes = 0,
  transactionMs = 0;

function instrument({ sql }) {
  for (const method of ["get", "run", "exec"]) {
    const original = sql[method];
    sql[method] = (query, ...args) => {
      calls++;
      const result = original(query, ...args);
      if (method === "get") {
        if (query.startsWith("SELECT data FROM blocks")) blockReads++;
        sqlBytes += result?.length ?? 0;
      }
      return result;
    };
  }
}

async function fixture(name, body) {
  const db = openDatabase(name === "memory" ? ":memory:" : join(dir, name));
  instrument(db);
  const transaction = db.transaction;
  db.transaction = (fn) =>
    transaction(() => {
      const start = performance.now();
      fn();
      transactionMs += performance.now() - start;
    });
  const view = db.openView;
  if (view)
    db.openView = () => {
      const connection = view();
      instrument(connection);
      return connection;
    };
  const store = createStorage(loadModule(), db);
  try {
    let head = await store.head();
    const commit = async (mutations) => {
      const old = head;
      const result = await store.commit({ expected: head, mutations });
      assert.equal(result.tag, "committed");
      head = result.revision;
      return [old, head];
    };
    await body(store, commit);
  } finally {
    await store.close();
  }
}

async function measure(label, operation, samples = 20) {
  const results = [];
  for (let i = samples === 1 ? 1 : 0; i <= samples; i++) {
    calls = blockReads = sqlBytes = transactionMs = 0;
    const start = performance.now();
    await operation(i);
    const ms = performance.now() - start;
    if (i) results.push({ ms, calls, blockReads, sqlBytes, transactionMs });
  }
  function percentile(field, p = 0.5) {
    const sorted = results.map((r) => r[field]).sort((a, b) => a - b);
    return +sorted[Math.ceil(samples * p) - 1].toFixed(3);
  }
  rows.push({
    label,
    samples,
    p50: percentile("ms"),
    p95: samples === 1 ? "-" : percentile("ms", 0.95),
    sql: percentile("calls"),
    blocks: percentile("blockReads"),
    readKiB: +(percentile("sqlBytes") / 1024).toFixed(1),
    txBody: percentile("transactionMs"),
  });
}

try {
  for (const size of [1000, 10000, 100000]) {
    await fixture(String(size), async (store, commit) => {
      const value = new Uint8Array(128);
      await commit(Array.from({ length: size }, (_, i) => put(i, value)));
      for (const count of [1, 31, 32, 33, 64]) {
        const edits = Array.from({ length: count }, (_, i) => put(i, value));
        await measure(`${size} replace ${count}`, async (i) => {
          value[0] = i + 1;
          await commit(edits);
        });
      }
      let pair;
      await measure(`${size} append`, async (i) => {
        pair = await commit([put(size + i, value)]);
      });
      await measure(`${size} diff append`, async () => {
        let count = 0;
        for await (const change of store.diff(...pair)) {
          assert.equal(change.tag, "added");
          assert.deepEqual(change.key, key(size + 20));
          count++;
        }
        assert.equal(count, 1);
      });
      if (size === 10000) {
        value[0] = 99;
        const revisions = await commit(
          Array.from({ length: size }, (_, i) => put(i, value)),
        );
        for (const limit of [1, size]) {
          await measure(`10k diff consume ${limit}`, async () => {
            let count = 0;
            for await (const change of store.diff(...revisions)) {
              assert.equal(change.tag, "modified");
              if (++count === limit) break;
            }
            assert.equal(count, limit);
          });
        }
      }
    });
  }

  for (const bytes of [65520, 65521, 65536, 1048576]) {
    await fixture(`payload${bytes}`, async (store, commit) => {
      const k = key(0);
      await commit([put(0, new Uint8Array(bytes))]);
      const snap = await store.snapshot();
      try {
        await measure(`${bytes} has`, async () => assert.ok(await snap.has(k)));
        await measure(`${bytes} get`, async () =>
          assert.equal((await snap.get(k)).length, bytes),
        );
        // An 8-byte key and two length fields add 16 bytes to the encoded row.
        await measure(`${bytes} scan one`, async () => {
          const first = await Array.fromAsync(snap.scan({ limit: 1 }));
          assert.equal(first[0].value.length, bytes);
        });
      } finally {
        snap.close();
      }
    });
  }

  for (const mode of ["file", "memory"]) {
    await fixture(mode, async (store, commit) => {
      for (let i = 0; i < 5000; i++) await commit([put(0, key(i))]);
      await measure(`${mode} history first`, async () => {
        for await (const revision of store.history()) {
          assert.ok(revision.parent);
          return;
        }
        assert.fail("missing head");
      });
      await measure(
        `${mode} GC 10002 blocks`,
        async () => {
          const gc = await store.collectGarbage({ keepLatest: 1 });
          assert.equal(gc.scannedBlocks, 10002);
          assert.equal(gc.deletedBlocks, 10000);
        },
        1,
      );
    });
  }
  // Empty commits add exactly one revision block each. Keep the initial
  // tree shared to isolate the cost of sweeping the block index.
  if (process.argv.includes("--large")) {
    for (const blocks of [100000, 1000000]) {
      await fixture("memory", async (store, commit) => {
        for (let i = 2; i < blocks; i++) await commit([]);
        await measure(
          `memory GC ${blocks}`,
          async () => {
            const gc = await store.collectGarbage({ keepLatest: 1 });
            assert.equal(gc.scannedBlocks, blocks);
            assert.equal(gc.deletedBlocks, blocks - 2);
          },
          1,
        );
      });
    }
  }
  if (process.argv.includes("--check")) {
    // Use deterministic work counters. Durations vary with runner load.
    const budgets = [
      ["100000 replace 1", "blocks", 20],
      ["100000 replace 33", "blocks", 25],
      ["100000 append", "blocks", 25],
      ["100000 diff append", "blocks", 50],
      ["10k diff consume 1", "blocks", 50],
      ["1048576 has", "blocks", 1],
      ["1048576 get", "blocks", 2],
      ["65521 scan one", "blocks", 1],
      ["memory history first", "blocks", 64],
      ["memory GC 10002 blocks", "sql", 30],
    ];
    if (process.argv.includes("--large"))
      budgets.push(["memory GC 1000000", "sql", 2000]);
    for (const [label, field, max] of budgets) {
      const row = rows.find((r) => r.label === label);
      assert.ok(
        row && row[field] <= max,
        `${label}: expected <= ${max} ${field}, got ${row?.[field]}`,
      );
    }
  }
  console.error(
    process.version,
    cpus()[0].model,
    "process peak RSS KiB",
    process.resourceUsage().maxRSS,
  );
  if (process.argv.includes("--json")) console.log(JSON.stringify(rows));
  else console.table(rows);
} finally {
  await rm(dir, { recursive: true, force: true });
}
