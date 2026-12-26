// pnpm build && node benchmarks/storage/contention.mjs
// Race a second SQLite writer against an already-started storage transaction.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import { loadModule, openDatabase } from "../../packages/storage/dist/node.js";
import { createStorage } from "../../packages/storage/dist/storage.js";

if (!isMainThread) {
  const db = new DatabaseSync(workerData.path);
  db.exec("PRAGMA busy_timeout = 10000");
  const signal = workerData.signal;
  parentPort.postMessage("ready");
  for (;;) {
    Atomics.wait(signal, 0, 0);
    if (Atomics.exchange(signal, 0, 0) === 2) break;
    const start = performance.now();
    db.exec("BEGIN IMMEDIATE");
    const elapsed = performance.now() - start;
    db.exec("ROLLBACK");
    parentPort.postMessage(elapsed);
  }
  db.close();
} else {
  const dir = await mkdtemp(join(tmpdir(), "storage-contention-"));
  const path = join(dir, "db");
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const db = openDatabase(path);
  const run = db.sql.run;
  let probe = false;
  db.sql.run = (...args) => {
    const result = run(...args);
    if (probe) {
      probe = false;
      Atomics.store(signal, 0, 1);
      Atomics.notify(signal, 0);
    }
    return result;
  };
  const storage = createStorage(loadModule(), db);
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { path, signal },
  });
  try {
    await once(worker, "message");
    let head = await storage.head();
    const value = new Uint8Array(128);
    const encoder = new TextEncoder();
    const edits = Array.from({ length: 100000 }, (_, i) => ({
      tag: "put",
      key: encoder.encode(String(i).padStart(8, "0")),
      value,
    }));
    async function commit(mutations) {
      const result = await storage.commit({ expected: head, mutations });
      assert.equal(result.tag, "committed");
      head = result.revision;
    }
    await commit(edits);
    for (const count of [1, 33, 10000]) {
      const waits = [];
      const batch = edits.slice(0, count);
      for (let i = 0; i <= 20; i++) {
        value[0]++;
        const reply = once(worker, "message");
        probe = true;
        await commit(batch);
        const [wait] = await reply;
        if (i) waits.push(wait);
      }
      waits.sort((a, b) => a - b);
      console.log(count, "edits, competing BEGIN IMMEDIATE ms", {
        p50: waits[9].toFixed(3),
        p95: waits[18].toFixed(3),
      });
    }
    const exit = once(worker, "exit");
    Atomics.store(signal, 0, 2);
    Atomics.notify(signal, 0);
    assert.deepEqual(await exit, [0]);
  } finally {
    await worker.terminate();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}
