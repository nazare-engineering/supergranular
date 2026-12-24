// Run after pnpm build. Warm file-backed SQLite, one writer, synthetic data.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeKey, openStorage } from "../../packages/storage/dist/index.js";

const dir = await mkdtemp(join(tmpdir(), "supergranular-sparse-"));
try {
  const s = await openStorage({ path: join(dir, "db") });
  const key = (i) => encodeKey(String(i).padStart(8, "0"));
  const val = new Uint8Array(128);
  let { revision: head } = await s.commit({
    expected: await s.head(),
    mutations: Array.from({ length: 10000 }, (_, i) => ({
      tag: "put",
      key: key(i),
      value: val,
    })),
  });
  const times = { scan: [], update: [], diff: [] };
  for (let i = 0; i < 9; i++) {
    const snap = await s.snapshot(head),
      old = head,
      k = key(i * 137);
    let t = performance.now();
    let count = 0;
    for await (const entry of snap.scan({ limit: 1 })) {
      assert.deepEqual(entry.key, key(0));
      count++;
    }
    assert.equal(count, 1);
    times.scan.push(performance.now() - t);
    snap.close();
    val[0] = i + 1;
    t = performance.now();
    const r = await s.commit({
      expected: head,
      mutations: [{ tag: "put", key: k, value: val }],
    });
    assert.equal(r.tag, "committed");
    head = r.revision;
    times.update.push(performance.now() - t);
    t = performance.now();
    count = 0;
    for await (const c of s.diff(old, head)) {
      assert.equal(c.tag, "modified");
      assert.deepEqual(c.key, k);
      count++;
    }
    assert.equal(count, 1);
    times.diff.push(performance.now() - t);
  }
  for (const [name, values] of Object.entries(times)) {
    const v = values.slice(1).sort((a, b) => a - b);
    console.log(name, ((v[3] + v[4]) / 2).toFixed(2), "ms median");
  }
  await s.close();
} finally {
  await rm(dir, { recursive: true, force: true });
}
