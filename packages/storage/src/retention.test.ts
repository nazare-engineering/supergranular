import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { bytesEqual } from "./bytes.js";
import {
  createMemoryStorage,
  openStorage,
  type Storage,
  StorageException,
} from "./index.js";
import { createStorageEngine } from "./reference/engine.js";
import { encodePayload } from "./reference/payload.js";
import type { SnapshotView } from "./reference/persistence.js";
import { MemoryPersistence } from "./reference/persistence-memory.js";
import { SqlitePersistence } from "./reference/persistence-sqlite.js";
import { buildTree } from "./reference/prolly.js";
import type { Hash } from "./types.js";

const byte = Uint8Array.of.bind(Uint8Array);

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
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
    const dir = await mkdtemp(join(tmpdir(), "supergranular-retention-")),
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

test("writer returns conflict when GC prunes its base during tree reads", {
  timeout: 5000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "supergranular-writer-gc-"));
  const path = join(dir, "db");
  const reached = gate();
  const resume = gate();
  let target: Hash | undefined;
  let released = false;
  class PausingPersistence extends SqlitePersistence {
    override openView(): SnapshotView {
      const view = super.openView();
      return {
        head: view.head,
        read: async (hash) => {
          if (target && bytesEqual(hash, target)) {
            target = undefined;
            reached.resolve();
            await resume.promise;
          }
          return view.read(hash);
        },
        close: () => {
          released = true;
          view.close();
        },
      };
    }
  }
  const a = await createStorageEngine(new PausingPersistence({ path }));
  const b = await openStorage({ path });
  try {
    const base = await put(a, 1, 10);
    target = (await a.revision(base)).root;
    released = false;
    const stale = a.commit({
      expected: base,
      mutations: [{ tag: "put", key: byte(1), value: byte(20) }],
    });
    try {
      await Promise.race([
        reached.promise,
        stale.then(() =>
          assert.fail("writer finished before the gated tree read"),
        ),
      ]);
      const winner = await put(b, 1, 30);
      assert.ok((await b.collectGarbage({ keepLatest: 1 })).deletedBlocks > 0);
      await assert.rejects(
        b.snapshot(base),
        (e) =>
          e instanceof StorageException &&
          e.storageError.tag === "revision-not-found",
      );
      resume.resolve();
      assert.deepEqual(await stale, { tag: "conflict", head: winner });
      assert.ok(released);
      const snapshot = await b.snapshot();
      try {
        assert.deepEqual(await snapshot.get(byte(1)), byte(30));
      } finally {
        snapshot.close();
      }
    } finally {
      resume.resolve();
      await stale.catch(() => undefined);
    }
  } finally {
    await a.close();
    await b.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("history and diff finish from one view after another connection prunes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supergranular-iterator-gc-"));
  const path = join(dir, "db");
  const a = await openStorage({ path });
  const b = await openStorage({ path });
  try {
    const base = await put(a, 1, 10);
    const big = new Uint8Array(64 * 1024).fill(17);
    const result = await a.commit({
      expected: base,
      mutations: [
        { tag: "put", key: byte(1), value: byte(11) },
        { tag: "put", key: byte(2), value: big },
      ],
    });
    assert.equal(result.tag, "committed");
    const history = a.history()[Symbol.asyncIterator]();
    const diff = a.diff(base, result.revision)[Symbol.asyncIterator]();
    assert.deepEqual((await history.next()).value?.id, result.revision);
    assert.deepEqual((await diff.next()).value, {
      tag: "modified",
      key: byte(1),
      before: byte(10),
      after: byte(11),
    });
    const winner = await b.commit({
      expected: result.revision,
      mutations: [{ tag: "delete", key: byte(2) }],
    });
    assert.equal(winner.tag, "committed");
    await b.collectGarbage({ keepLatest: 1 });
    await assert.rejects(
      b.revision(base),
      (e) =>
        e instanceof StorageException &&
        e.storageError.tag === "revision-not-found",
    );
    assert.deepEqual((await history.next()).value?.id, base);
    assert.deepEqual((await diff.next()).value, {
      tag: "added",
      key: byte(2),
      after: big,
    });
    assert.equal((await diff.next()).done, true);
    await history.return?.();
  } finally {
    await a.close();
    await b.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GC marks a shared tree only once across retained revisions", async () => {
  let watched: Hash | undefined;
  let reads = 0;
  class CountedPersistence extends MemoryPersistence {
    override async readBlocks(hashes: readonly Hash[]) {
      for (const hash of hashes)
        if (watched && bytesEqual(watched, hash)) reads++;
      return super.readBlocks(hashes);
    }
  }
  const storage = await createStorageEngine(new CountedPersistence());
  try {
    const id = await put(storage, 1, 2);
    watched = (await storage.revision(id)).root;
    for (let i = 0; i < 5; i++)
      await storage.commit({ expected: await storage.head(), mutations: [] });
    reads = 0;
    assert.equal((await storage.collectGarbage()).retainedRevisions, 7);
    assert.equal(reads, 1);
  } finally {
    await storage.close();
  }
});

test("GC rejects a missing retained tree block", async () => {
  const dir = await mkdtemp(join(tmpdir(), "supergranular-corruption-")),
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
        buildTree(
          entries.map(({ key, value }) => ({
            key,
            value: encodePayload(value).value,
          })),
        ).root,
      );
    }
  } finally {
    await s.close();
  }
});
