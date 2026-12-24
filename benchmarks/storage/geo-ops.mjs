// Storage-only synthetic workload, not a replay. Sizes from the Dec 9 audit.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeKey,
  openStorage,
  prefixRange,
} from "../../packages/storage/dist/index.js";
import { createStorageEngine } from "../../packages/storage/dist/reference/engine.js";
import { SqlitePersistence } from "../../packages/storage/dist/reference/persistence-sqlite.js";
import { replayRawSqlite } from "./raw-sqlite.mjs";

const runs = Number(process.argv[2] ?? 3);
assert.ok(
  Number.isSafeInteger(runs) && runs > 0,
  "Run count must be a positive integer",
);
const seedKeys = Number(process.argv[3] ?? 50261);
assert.ok(
  Number.isSafeInteger(seedKeys) && seedKeys >= 25006,
  "Seed needs at least 25,006 keys",
);
const compareRaw = process.argv.includes("--raw");
const sizes = [332753, 463470, 741735, 4059142];
const put = (key, value) => ({ tag: "put", key: encodeKey(key), value });
const value = (size, tag) => new Uint8Array(size).fill(tag);
const samples = new Map();

class MeasuredSqlite extends SqlitePersistence {
  metrics;
  trace = [];

  async readBlocks(hashes) {
    const start = performance.now();
    const result = await super.readBlocks(hashes);
    if (this.metrics) {
      this.metrics.readMs += performance.now() - start;
      this.metrics.reads += hashes.length;
      for (const block of result) this.metrics.readBytes += block?.length ?? 0;
    }
    return result;
  }

  openView() {
    const view = super.openView();
    return {
      ...view,
      read: (hash) => {
        const start = performance.now();
        const result = view.read(hash);
        if (this.metrics) {
          this.metrics.readMs += performance.now() - start;
          this.metrics.reads++;
          this.metrics.readBytes += result?.length ?? 0;
          if (compareRaw) this.metrics.hashes.push(hash);
        }
        return result;
      },
    };
  }

  async publish(publication) {
    const start = performance.now();
    const result = await super.publish(publication);
    if (compareRaw && result)
      this.trace.push({
        publication,
        reads: this.metrics?.hashes ?? [],
        metrics: this.metrics,
      });
    if (this.metrics) {
      this.metrics.publishMs += performance.now() - start;
      this.metrics.publishBlocks += publication.blocks.length;
      for (const { data } of publication.blocks)
        this.metrics.publishBytes += data.length;
    }
    return result;
  }
}

async function run() {
  const dir = await mkdtemp(join(tmpdir(), "supergranular-geo-"));
  const path = join(dir, "bench.db");
  let storage;
  let persistence;
  try {
    persistence = new MeasuredSqlite({ path });
    storage = await createStorageEngine(persistence);
    const tiny = value(96, 1);
    async function commit(label, mutations) {
      const expected = await storage.head();
      const m = {
        readMs: 0,
        reads: 0,
        readBytes: 0,
        publishMs: 0,
        publishBlocks: 0,
        publishBytes: 0,
        hashes: [],
      };
      persistence.metrics = m;
      const start = performance.now();
      const result = await storage.commit({ expected, mutations });
      const totalMs = performance.now() - start;
      persistence.metrics = undefined;
      assert.equal(result.tag, "committed");
      const list = samples.get(label) ?? [];
      Object.assign(m, { totalMs, engineMs: totalMs - m.readMs - m.publishMs });
      list.push(m);
      samples.set(label, list);
      return result.revision;
    }
    const base = await commit(`Seed ${seedKeys} keys`, [
      ...Array.from({ length: seedKeys - sizes.length }, (_, i) =>
        put(`small/${String(i).padStart(6, "0")}`, tiny),
      ),
      ...sizes.map((n, i) => put(`payload/${i}`, value(n, i))),
    ]);
    const latest = await commit("Insert 7,809 small keys", [
      ...Array.from({ length: 849 }, (_, i) => put(`item/${i}`, tiny)),
      ...Array.from({ length: 6960 }, (_, i) => put(`link/${i}`, value(16, 2))),
    ]);
    await commit("Single small-key insertion", [put("small/025001a", tiny)]);
    await commit("Replace 742 KB + insert", [
      put("payload/2", value(sizes[2], 7)),
      put("small/025001b", tiny),
    ]);
    await storage.close();
    if (compareRaw) {
      const timings = replayRawSqlite(join(dir, "raw.db"), persistence.trace);
      for (const [index, { metrics }] of persistence.trace.entries()) {
        if (metrics) Object.assign(metrics, timings[index]);
      }
      persistence.trace.length = 0;
    }
    storage = await openStorage({ path });
    for (const revision of [base, latest, undefined]) {
      const snap = await storage.snapshot(revision);
      try {
        for (const [i, n] of sizes.entries()) {
          assert.deepEqual(
            await snap.get(encodeKey(`payload/${i}`)),
            value(n, i === 2 && !revision ? 7 : i),
          );
        }
        assert.equal(await snap.has(encodeKey("link/6959")), revision !== base);
        assert.equal(await snap.has(encodeKey("small/025001b")), !revision);
        let count = 0;
        for await (const _ of snap.scan({
          range: prefixRange(encodeKey("small/")),
          limit: 10,
        }))
          count++;
        assert.equal(count, 10);
      } finally {
        snap.close();
      }
    }
  } finally {
    try {
      if (storage) await storage.close();
      else await persistence?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

for (let i = 0; i < runs; i++) await run();
console.log(
  `${runs} fresh format v2, file-backed SQLite runs. Historical and current payloads verified after reopen.`,
);
for (const [label, rows] of samples) {
  const totals = rows.map((r) => r.totalMs);
  const format = (field) => median(rows.map((r) => r[field])).toFixed(1);
  const ordered = [...totals].sort((a, b) => a - b);
  const p95 =
    rows.length >= 20
      ? `; p95 ${ordered[Math.ceil(rows.length * 0.95) - 1].toFixed(1)} ms`
      : "";
  console.log(
    `${label}: ${format("totalMs")} ms median (${ordered[0].toFixed(1)}–${ordered.at(-1).toFixed(1)})${p95}`,
  );
  console.log(
    `  Block reads ${format("readMs")} ms; engine + other ${format("engineMs")} ms; publish ${format("publishMs")} ms (phase medians)`,
  );
  console.log(
    `  Blocks read: ${format("reads")} (${format("readBytes")} bytes); submitted: ${format("publishBlocks")} (${format("publishBytes")} bytes before deduplication)`,
  );
  if (compareRaw) {
    const raw = rows.map((r) => r.rawTotalMs).sort((a, b) => a - b);
    const tail =
      raw.length >= 20
        ? `; p95 ${raw[Math.ceil(raw.length * 0.95) - 1].toFixed(1)} ms`
        : "";
    console.log(
      `  Raw SQLite ${format("rawTotalMs")} ms median${tail}; read view ${format("rawReadMs")} ms, write statements ${format("rawWriteMs")} ms, COMMIT ${format("rawCommitMs")} ms (phase medians)`,
    );
  }
}
