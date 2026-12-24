// TEMPORARY: where does native garbage collection spend its time?
import { spawnSync } from "node:child_process";
import { mkdtempSync, copyFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openStorage } from "./node.mjs";
const program = new URL("dist/kbs-sqlite", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "diag-"));
const key = (i) => Uint8Array.of(i >>> 16, i >>> 8, i);
for (const n of [15_000, 60_000, 240_000]) {
  const path = join(dir, `${n}.db`);
  const s = await openStorage({ path });
  for (const seed of [1, 2]) {
    const r = await s.commit({ expected: await s.head(), mutations: Array.from({ length: n }, (_, i) => ({ tag: "put", key: key(i), value: Uint8Array.of(seed) })) });
    if (r.tag !== "committed") throw new Error("conflict");
  }
  await s.close();
  for (const keep of ["9", "1"]) {
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const start = performance.now();
    const r = spawnSync(program, ["gc", copy, keep, "-", "-"], { encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env } });
    const total = performance.now() - start;
    const sums = new Map();
    for (const line of r.stderr.split("\n")) {
      const m = /^T (\d+) (.*)$/.exec(line);
      if (!m) { if (line) console.log("?", line.slice(0, 200)); continue; }
      const e = sums.get(m[2]) ?? { calls: 0, ns: 0, worst: 0 };
      e.calls += 1; e.ns += Number(m[1]); e.worst = Math.max(e.worst, Number(m[1]));
      sums.set(m[2], e);
    }
    console.log(`\nn=${n} keep=${keep}: ${r.stdout.trim()} | exit ${r.status} | total ${total.toFixed(0)} ms`);
    for (const [sql, { calls, ns, worst }] of sums)
      console.log(`  ${(ns / 1e6).toFixed(1)} ms, ${calls} calls, ${(ns / calls / 1e3).toFixed(1)} us each, worst ${(worst / 1e6).toFixed(2)} ms: ${sql.slice(0, 80)}`);
  }
  const db = join(dir, "profile.db");
  copyFileSync(path, db);
  if (n === 60_000 && process.env.PERF) {
    const p = spawnSync(process.env.PERF, ["record", "-F", "1999", "-g", "-o", "/tmp/perf.data", program, "gc", db, "1", "-", "-"], { encoding: "utf8", maxBuffer: 1 << 30 });
    console.log("perf", p.status, p.error?.message ?? "");
    for (const args of [["report", "--no-children", "-g", "none"], ["report", "--children", "-g", "none"]]) {
      const q = spawnSync(process.env.PERF, [...args, "--stdio", "-i", "/tmp/perf.data"], { encoding: "utf8", maxBuffer: 1 << 28 });
      console.log(q.stdout.split("\n").filter((l) => /\d%/.test(l)).slice(0, 45).join("\n"), q.status ? q.stderr.slice(0, 500) : "");
    }
  }
}
