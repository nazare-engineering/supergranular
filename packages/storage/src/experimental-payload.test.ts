import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createStorageEngine } from "./engine.js";
import { openStorage, StorageException } from "./index.js";
import { SqlitePersistence } from "./persistence-sqlite.js";
import type { Mutation, Storage } from "./types.js";

async function apply(store: Storage, mutations: readonly Mutation[]) {
  const r = await store.commit({ expected: await store.head(), mutations });
  assert.equal(r.tag, "committed");
  return r.revision;
}

test("experimental payload references survive reopen and retain only live payloads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kbs-payload-"));
  const path = join(dir, "db");
  const backend = () =>
    new SqlitePersistence({ path, experimentalPayloads: true });
  let persistence = backend();
  let store = await createStorageEngine(persistence);
  try {
    const key = Uint8Array.of(1),
      other = Uint8Array.of(2),
      small = Uint8Array.of(3);
    const original = new Uint8Array(65536).fill(7);
    const updated = new Uint8Array(65537).fill(8);
    const older = await apply(store, [
      { tag: "put", key, value: original },
      { tag: "put", key: other, value: original },
      { tag: "put", key: small, value: Uint8Array.of(1, 2) },
    ]);
    // Genesis leaf/revision, first commit leaf/revision, one deduplicated payload.
    assert.equal((await persistence.listBlocks()).length, 5);
    const newer = await apply(store, [{ tag: "put", key, value: updated }]);
    await store.close();
    await assert.rejects(
      openStorage({ path }),
      (e) =>
        e instanceof StorageException &&
        e.storageError.tag === "unsupported-format",
    );
    persistence = backend();
    store = await createStorageEngine(persistence);
    const old = await store.snapshot(older);
    assert.deepEqual(await old.get(key), original);
    const current = await store.snapshot();
    assert.deepEqual(await current.get(key), updated);
    assert.deepEqual(await current.get(small), Uint8Array.of(1, 2));
    const scanned = [];
    for await (const entry of current.scan()) scanned.push(entry.value);
    assert.deepEqual(scanned, [updated, original, Uint8Array.of(1, 2)]);
    current.close();
    const changes = [];
    for await (const change of store.diff(older, newer)) changes.push(change);
    assert.deepEqual(changes, [
      { tag: "modified", key, before: original, after: updated },
    ]);
    await store.collectGarbage({ keepLatest: 1 });
    const kept = await store.snapshot();
    assert.deepEqual(await kept.get(other), original);
    kept.close();
    await apply(store, [{ tag: "delete", key: other }]);
    const swept = await store.collectGarbage({ keepLatest: 1 });
    assert.equal(swept.retainedBlocks, 3); // current leaf/revision and updated payload
    assert.deepEqual(await old.get(key), original);
    old.close();
    const final = await store.snapshot();
    assert.deepEqual(await final.get(key), updated);
    final.close();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
