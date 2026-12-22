// Storage-only synthetic workload, not a replay. Sizes from the Dec 9 audit.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorageEngine } from "../../packages/storage/dist/engine.js";
import {
  encodeKey,
  openStorage,
  prefixRange,
} from "../../packages/storage/dist/index.js";
import { SqlitePersistence } from "../../packages/storage/dist/persistence-sqlite.js";

const runs = Number(process.argv[2] ?? 3);
assert.ok(
  Number.isSafeInteger(runs) && runs > 0,
  "Run count must be a positive integer",
);
const sizes = [332753, 463470, 741735, 4059142];
const put = (key, value) => ({ tag: "put", key: encodeKey(key), value });
const value = (size, tag) => new Uint8Array(size).fill(tag);
const samples = new Map();

class MeasuredSqlite extends SqlitePersistence {
  metrics;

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

  async publish(publication) {
    const start = performance.now();
    const result = await super.publish(publication);
    if (this.metrics) {
      this.metrics.publishMs += performance.now() - start;
      this.metrics.publishBlocks += publication.blocks.length;
      for (const { data } of publication.blocks)
        this.metrics.publishBytes += data.length;
    }
    return result;
  }
}

async function run(experimentalPayloads) {
  const dir = await mkdtemp(join(tmpdir(), "kbs-geo-"));
  const path = join(dir, "bench.db");
  let storage;
  let persistence;
  try {
    persistence = new MeasuredSqlite({ path, experimentalPayloads });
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
      };
      persistence.metrics = m;
      const start = performance.now();
      const result = await storage.commit({ expected, mutations });
      const totalMs = performance.now() - start;
      persistence.metrics = undefined;
      assert.equal(result.tag, "committed");
      const key = `${experimentalPayloads ? "external" : "inline"} · ${label}`;
      const list = samples.get(key) ?? [];
      list.push({ ...m, totalMs, engineMs: totalMs - m.readMs - m.publishMs });
      samples.set(key, list);
      return result.revision;
    }
    const base = await commit("Seed 50,261 keys", [
      ...Array.from({ length: 50257 }, (_, i) =>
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
    storage = experimentalPayloads
      ? await createStorageEngine(
          new SqlitePersistence({ path, experimentalPayloads }),
        )
      : await openStorage({ path });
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

const mode = process.argv[3] ?? "inline";
assert.ok(
  ["inline", "external", "compare"].includes(mode),
  "Mode: inline, external, or compare",
);
for (let i = 0; i < runs; i++) {
  if (mode === "compare") {
    await run(i % 2 === 1);
    await run(i % 2 === 0);
  } else await run(mode === "external");
}
console.log(
  `${runs} fresh file-backed SQLite runs per mode. Historical and current payloads verified after reopen.`,
);
for (const [label, rows] of samples) {
  const totals = rows.map((r) => r.totalMs);
  const format = (field) => median(rows.map((r) => r[field])).toFixed(1);
  console.log(
    `${label}: ${format("totalMs")} ms median (${Math.min(...totals).toFixed(1)}–${Math.max(...totals).toFixed(1)})`,
  );
  console.log(
    `  Block reads ${format("readMs")} ms; engine + other ${format("engineMs")} ms; publish ${format("publishMs")} ms (phase medians)`,
  );
  console.log(
    `  Blocks read: ${format("reads")} (${format("readBytes")} bytes); submitted: ${format("publishBlocks")} (${format("publishBytes")} bytes before deduplication)`,
  );
}
