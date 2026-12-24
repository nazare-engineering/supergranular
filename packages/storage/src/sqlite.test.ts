import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  decodeUtf8,
  encodeKey,
  encodeUtf8,
  openStorage,
  StorageException,
} from "./index.js";

async function temporaryDatabase(): Promise<{
  directory: string;
  path: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "supergranular-storage-"));
  return { directory, path: join(directory, "storage.sqlite") };
}

function hasErrorTag(tag: string) {
  return (error: unknown): boolean =>
    error instanceof StorageException && error.storageError.tag === tag;
}

test("SQLite persists revisions across reopen and coordinates conflicting writers", async () => {
  const temporary = await temporaryDatabase();
  try {
    const first = await openStorage({ path: temporary.path });
    const second = await openStorage({ path: temporary.path });
    const expected = await first.head();
    assert.deepEqual(await second.head(), expected);

    const committed = await first.commit({
      expected,
      mutations: [
        {
          key: encodeKey("message/1"),
          tag: "put",
          value: encodeUtf8("persistent"),
        },
      ],
    });
    assert.equal(committed.tag, "committed");

    const conflict = await second.commit({
      expected,
      mutations: [
        {
          key: encodeKey("message/2"),
          tag: "put",
          value: encodeUtf8("lost"),
        },
      ],
    });
    assert.equal(conflict.tag, "conflict");
    await first.close();
    await second.close();

    const reopened = await openStorage({ path: temporary.path });
    const value = await (await reopened.snapshot()).get(encodeKey("message/1"));
    assert.ok(value);
    assert.equal(decodeUtf8(value), "persistent");
    assert.equal(
      await (await reopened.snapshot()).has(encodeKey("message/2")),
      false,
    );
    await reopened.close();
  } finally {
    await rm(temporary.directory, { force: true, recursive: true });
  }
});

test("SQLite retention and garbage collection survive reopening", async () => {
  const temporary = await temporaryDatabase();
  try {
    const storage = await openStorage({
      path: temporary.path,
      clock: () => 5n,
    });
    const revisions = [await storage.head()];
    for (let index = 0; index < 5; index += 1) {
      const outcome = await storage.commit({
        expected: revisions[revisions.length - 1] ?? new Uint8Array(),
        mutations: [
          {
            key: encodeKey(`item/${index}`),
            tag: "put",
            value: encodeUtf8(String(index)),
          },
        ],
      });
      assert.equal(outcome.tag, "committed");
      if (outcome.tag === "committed") revisions.push(outcome.revision);
    }

    const result = await storage.collectGarbage({ keepLatest: 2 });
    assert.ok(result.deletedBlocks > 0);
    assert.equal(result.retainedRevisions, 2);
    await storage.close();

    const reopened = await openStorage({ path: temporary.path });
    assert.equal((await collect(reopened.history())).length, 2);
    const latest = await (await reopened.snapshot()).get(encodeKey("item/4"));
    assert.ok(latest);
    assert.equal(decodeUtf8(latest), "4");
    const old = revisions[1];
    assert.ok(old);
    await assert.rejects(
      reopened.revision(old),
      hasErrorTag("revision-not-found"),
    );
    await reopened.close();
  } finally {
    await rm(temporary.directory, { force: true, recursive: true });
  }
});

test("SQLite detects corrupted content-addressed blocks", async () => {
  const temporary = await temporaryDatabase();
  try {
    const storage = await openStorage({ path: temporary.path });
    await storage.close();

    const database = new DatabaseSync(temporary.path);
    database.exec(`
      UPDATE blocks
      SET data = x'00'
      WHERE hash = (SELECT hash FROM roots WHERE name = 'head');
    `);
    database.close();

    await assert.rejects(
      openStorage({ path: temporary.path }),
      hasErrorTag("corruption"),
    );
  } finally {
    await rm(temporary.directory, { force: true, recursive: true });
  }
});

test("SQLite rejects unsupported storage formats", async () => {
  const temporary = await temporaryDatabase();
  try {
    const storage = await openStorage({ path: temporary.path });
    await storage.close();

    const database = new DatabaseSync(temporary.path);
    database
      .prepare(
        "UPDATE storage_metadata SET value = ? WHERE key = 'format-version'",
      )
      .run(Uint8Array.of(1));
    database.close();

    await assert.rejects(
      openStorage({ path: temporary.path }),
      hasErrorTag("unsupported-format"),
    );
  } finally {
    await rm(temporary.directory, { force: true, recursive: true });
  }
});

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of values) result.push(value);
  return result;
}
