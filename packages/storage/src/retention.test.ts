import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createMemoryStorage,
  openStorage,
  type Storage,
  StorageException,
} from "./index.js";
import { buildTree } from "./prolly.js";

const byte = Uint8Array.of.bind(Uint8Array);
async function put(s: Storage, key: number, value: number) {
  const r = await s.commit({
    expected: await s.head(),
    mutations: [{ tag: "put", key: byte(key), value: byte(value) }],
  });
  assert.equal(r.tag, "committed");
  return r.revision;
}
for (const backend of ["memory", "sqlite"])
  test(`${backend}: snapshot survives consecutive sweeps until release`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "kbs-retention-")),
      path = join(dir, "db");
    const a =
      backend === "sqlite"
        ? await openStorage({ path })
        : createMemoryStorage();
    const b = backend === "sqlite" ? await openStorage({ path }) : a;
    try {
      const old = await put(a, 1, 1);
      const snapshot = await a.snapshot(old);
      await put(b, 1, 2);
      await b.collectGarbage({ keepLatest: 1 });
      assert.equal((await b.collectGarbage()).deletedBlocks, 0);
      await assert.rejects(
        b.snapshot(old),
        (e) =>
          e instanceof StorageException &&
          e.storageError.tag === "revision-not-found",
      );
      assert.deepEqual(await snapshot.get(byte(1)), byte(1));
      for await (const e of snapshot.scan()) assert.deepEqual(e.value, byte(1));
      snapshot.close();
      snapshot.close();
      await assert.rejects(
        snapshot.get(byte(1)),
        (e) => e instanceof StorageException && e.storageError.tag === "closed",
      );
    } finally {
      await a.close();
      await b.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

test("GC rejects a missing retained tree block", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kbs-corruption-")),
    path = join(dir, "db");
  const s = await openStorage({ path });
  try {
    const { root } = await s.revision(await s.head());
    const db = new DatabaseSync(path);
    try {
      db.prepare("DELETE FROM blocks WHERE hash=?").run(root);
    } finally {
      db.close();
    }
    await assert.rejects(
      s.collectGarbage(),
      (e) =>
        e instanceof StorageException && e.storageError.tag === "corruption",
    );
  } finally {
    await s.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("incremental replacements produce the full builder root", async () => {
  const s = createMemoryStorage();
  try {
    const entries = Array.from({ length: 1200 }, (_, i) => ({
      key: byte(i >> 8, i & 255),
      value: byte(i & 255),
    }));
    await s.commit({
      expected: await s.head(),
      mutations: entries.map((e) => ({ ...e, tag: "put" })),
    });
    for (let i = 0; i < 30; i++) {
      const e = entries[(i * 199) % entries.length];
      assert.ok(e);
      e.value = byte(i, 0xff);
      const r = await s.commit({
        expected: await s.head(),
        mutations: [{ tag: "put", ...e }],
      });
      assert.equal(r.tag, "committed");
      assert.deepEqual(
        (await s.revision(r.revision)).root,
        buildTree(entries).root,
      );
    }
  } finally {
    await s.close();
  }
});
