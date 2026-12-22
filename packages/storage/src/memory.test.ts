import assert from "node:assert/strict";
import test from "node:test";
import {
  bytesEqual,
  bytesToHex,
  type Change,
  type CommitOutcome,
  createMemoryStorage,
  decodeUtf8,
  type Entry,
  encodeKey,
  encodeUtf8,
  prefixRange,
  type RevisionId,
  type RevisionInfo,
  StorageException,
} from "./index.js";

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of values) result.push(value);
  return result;
}

function committed(outcome: CommitOutcome): RevisionId {
  assert.equal(outcome.tag, "committed");
  return outcome.revision;
}

function strings(entries: readonly Entry[]): readonly [string, string][] {
  return entries.map(({ key, value }) => [decodeUtf8(key), decodeUtf8(value)]);
}

function changeStrings(changes: readonly Change[]): unknown[] {
  return changes.map((change) => {
    if (change.tag === "added") {
      return {
        after: decodeUtf8(change.after),
        key: decodeUtf8(change.key),
        tag: change.tag,
      };
    }
    if (change.tag === "deleted") {
      return {
        before: decodeUtf8(change.before),
        key: decodeUtf8(change.key),
        tag: change.tag,
      };
    }
    return {
      after: decodeUtf8(change.after),
      before: decodeUtf8(change.before),
      key: decodeUtf8(change.key),
      tag: change.tag,
    };
  });
}

function hasErrorTag(tag: string) {
  return (error: unknown): boolean =>
    error instanceof StorageException && error.storageError.tag === tag;
}

test("initializes with an immutable empty genesis revision", async () => {
  const storage = createMemoryStorage({ clock: () => 10n });
  const head = await storage.head();
  const snapshot = await storage.snapshot();
  const info = await storage.revision(head);

  assert.ok(bytesEqual(snapshot.revision, head));
  assert.equal(info.parent, null);
  assert.equal(info.timestamp, 10n);
  assert.deepEqual(await collect(snapshot.scan()), []);
  assert.deepEqual(await collect(storage.history()), [info]);
});

test("commits ordered mutations atomically and isolates byte buffers", async () => {
  const storage = createMemoryStorage({ clock: () => 20n });
  const genesis = await storage.head();
  const key = encodeKey("message/1");
  const first = encodeUtf8("first");
  const second = encodeUtf8("second");
  const metadata = encodeUtf8("metadata");

  const revision = committed(
    await storage.commit({
      expected: genesis,
      metadata,
      mutations: [
        { key, tag: "put", value: first },
        { key, tag: "delete" },
        { key, tag: "put", value: second },
      ],
    }),
  );

  key.fill(0);
  first.fill(0);
  second.fill(0);
  metadata.fill(0);

  const snapshot = await storage.snapshot(revision);
  const value = await snapshot.get(encodeKey("message/1"));
  assert.equal(value && decodeUtf8(value), "second");
  value?.fill(0);
  assert.equal(
    decodeUtf8(
      (await snapshot.get(encodeKey("message/1"))) ?? new Uint8Array(),
    ),
    "second",
  );
  assert.equal(await snapshot.has(encodeKey("message/1")), true);
  assert.equal(await snapshot.has(encodeKey("missing")), false);

  const info = await storage.revision(revision);
  assert.equal(info.metadata && decodeUtf8(info.metadata), "metadata");
  info.id.fill(0);
  info.root.fill(0);
  info.metadata?.fill(0);
  const unchanged = await storage.revision(revision);
  assert.equal(
    unchanged.metadata && decodeUtf8(unchanged.metadata),
    "metadata",
  );
});

test("supports empty keys and values and deleting absent keys", async () => {
  const storage = createMemoryStorage();
  const genesis = await storage.head();
  const revision = committed(
    await storage.commit({
      expected: genesis,
      mutations: [
        { key: new Uint8Array(), tag: "put", value: new Uint8Array() },
        { key: encodeKey("absent"), tag: "delete" },
      ],
    }),
  );
  const snapshot = await storage.snapshot(revision);

  assert.deepEqual(await snapshot.get(new Uint8Array()), new Uint8Array());
  assert.equal(await snapshot.has(new Uint8Array()), true);
  assert.equal(await snapshot.has(encodeKey("absent")), false);
});

test("detects whole-head conflicts without modifying state", async () => {
  const storage = createMemoryStorage({ clock: () => 30n });
  const expected = await storage.head();

  const first = await storage.commit({
    expected,
    mutations: [{ key: encodeKey("a"), tag: "put", value: encodeUtf8("1") }],
  });
  const second = await storage.commit({
    expected,
    mutations: [{ key: encodeKey("b"), tag: "put", value: encodeUtf8("2") }],
  });

  assert.equal(first.tag, "committed");
  assert.equal(second.tag, "conflict");
  if (first.tag === "committed" && second.tag === "conflict") {
    assert.ok(bytesEqual(second.head, first.revision));
  }
  assert.deepEqual(strings(await collect((await storage.snapshot()).scan())), [
    ["a", "1"],
  ]);
});

test("creates revisions for no-op commits while reusing logical roots", async () => {
  const storage = createMemoryStorage({ clock: () => 40n });
  const genesis = await storage.head();
  const next = committed(
    await storage.commit({ expected: genesis, mutations: [] }),
  );
  const genesisInfo = await storage.revision(genesis);
  const nextInfo = await storage.revision(next);

  assert.equal(bytesEqual(genesis, next), false);
  assert.equal(bytesEqual(genesisInfo.root, nextInfo.root), true);
  assert.ok(nextInfo.parent && bytesEqual(nextInfo.parent, genesis));
});

test("keeps historical snapshots stable and traverses history to genesis", async () => {
  let now = 50n;
  const storage = createMemoryStorage({ clock: () => now++ });
  const genesis = await storage.head();
  const first = committed(
    await storage.commit({
      expected: genesis,
      mutations: [
        { key: encodeKey("key"), tag: "put", value: encodeUtf8("v1") },
      ],
    }),
  );
  const oldSnapshot = await storage.snapshot(first);
  const second = committed(
    await storage.commit({
      expected: first,
      mutations: [
        { key: encodeKey("key"), tag: "put", value: encodeUtf8("v2") },
      ],
    }),
  );

  const oldValue = await oldSnapshot.get(encodeKey("key"));
  const currentValue = await (await storage.snapshot()).get(encodeKey("key"));
  assert.ok(oldValue);
  assert.ok(currentValue);
  assert.equal(decodeUtf8(oldValue), "v1");
  assert.equal(decodeUtf8(currentValue), "v2");

  const history = await collect(storage.history(second));
  const [secondInfo, firstInfo, genesisInfo] = history;
  assert.equal(history.length, 3);
  assert.ok(secondInfo);
  assert.ok(firstInfo);
  assert.ok(genesisInfo);
  assert.ok(bytesEqual(secondInfo.id, second));
  assert.ok(bytesEqual(firstInfo.id, first));
  assert.ok(bytesEqual(genesisInfo.id, genesis));
});

test("scans in unsigned byte order with ranges, prefixes, reverse and limits", async () => {
  const storage = createMemoryStorage();
  const genesis = await storage.head();
  const keys = [
    new Uint8Array([0]),
    new Uint8Array([0, 1]),
    new Uint8Array([1]),
    new Uint8Array([0x80]),
    new Uint8Array([0xff]),
    new Uint8Array([0xff, 0]),
  ];
  const revision = committed(
    await storage.commit({
      expected: genesis,
      mutations: keys.map((key, index) => ({
        key,
        tag: "put" as const,
        value: new Uint8Array([index]),
      })),
    }),
  );
  const snapshot = await storage.snapshot(revision);

  assert.deepEqual(
    (await collect(snapshot.scan())).map(({ key }) => [...key]),
    [[0], [0, 1], [1], [128], [255], [255, 0]],
  );
  assert.deepEqual(
    (
      await collect(
        snapshot.scan({
          limit: 2,
          range: {
            lower: { inclusive: true, key: new Uint8Array([1]) },
            upper: { inclusive: true, key: new Uint8Array([0xff]) },
          },
          reverse: true,
        }),
      )
    ).map(({ key }) => [...key]),
    [[255], [128]],
  );
  assert.deepEqual(
    (
      await collect(
        snapshot.scan({ range: prefixRange(new Uint8Array([0xff])) }),
      )
    ).map(({ key }) => [...key]),
    [[255], [255, 0]],
  );
  assert.equal(
    (await collect(snapshot.scan({ range: prefixRange(new Uint8Array()) })))
      .length,
    6,
  );
});

test("reports net ordered differences with optional range filtering", async () => {
  const storage = createMemoryStorage();
  const genesis = await storage.head();
  const first = committed(
    await storage.commit({
      expected: genesis,
      mutations: [
        { key: encodeKey("a"), tag: "put", value: encodeUtf8("1") },
        { key: encodeKey("b"), tag: "put", value: encodeUtf8("2") },
        { key: encodeKey("d"), tag: "put", value: encodeUtf8("4") },
      ],
    }),
  );
  const second = committed(
    await storage.commit({
      expected: first,
      mutations: [
        { key: encodeKey("a"), tag: "delete" },
        { key: encodeKey("b"), tag: "put", value: encodeUtf8("3") },
        { key: encodeKey("c"), tag: "put", value: encodeUtf8("4") },
      ],
    }),
  );

  assert.deepEqual(changeStrings(await collect(storage.diff(first, second))), [
    { before: "1", key: "a", tag: "deleted" },
    { after: "3", before: "2", key: "b", tag: "modified" },
    { after: "4", key: "c", tag: "added" },
  ]);
  assert.deepEqual(
    changeStrings(
      await collect(storage.diff(first, second, prefixRange(encodeKey("b")))),
    ),
    [{ after: "3", before: "2", key: "b", tag: "modified" }],
  );
});

test("rejects invalid ranges, limits and missing revisions with typed errors", async () => {
  const storage = createMemoryStorage();
  const snapshot = await storage.snapshot();
  const missing = new Uint8Array(32).fill(7);

  assert.throws(
    () =>
      snapshot.scan({
        range: {
          lower: { inclusive: true, key: encodeKey("z") },
          upper: { inclusive: true, key: encodeKey("a") },
        },
      }),
    hasErrorTag("invalid-range"),
  );
  assert.throws(
    () => snapshot.scan({ limit: -1 }),
    hasErrorTag("invalid-input"),
  );
  await assert.rejects(
    storage.snapshot(missing),
    hasErrorTag("revision-not-found"),
  );
  await assert.rejects(
    collect(storage.history(missing)),
    hasErrorTag("revision-not-found"),
  );
});

test("matches an ordered-map model across randomized mutation sequences", async () => {
  const storage = createMemoryStorage({ clock: () => 70n });
  const model = new Map<string, { key: Uint8Array; value: Uint8Array }>();
  const revisions: Array<{
    id: RevisionId;
    state: ReadonlyArray<readonly [readonly number[], readonly number[]]>;
  }> = [];
  let seed = 0x5eed_1234;
  const random = (): number => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed;
  };
  const randomBytes = (maximumLength: number): Uint8Array => {
    const result = new Uint8Array(random() % (maximumLength + 1));
    for (let index = 0; index < result.length; index += 1) {
      result[index] = random() & 0xff;
    }
    return result;
  };

  let head = await storage.head();
  for (let commitIndex = 0; commitIndex < 75; commitIndex += 1) {
    const mutations = Array.from({ length: (random() % 5) + 1 }, () => {
      const key = randomBytes(4);
      if ((random() & 3) === 0) {
        return { key, tag: "delete" as const };
      }
      return { key, tag: "put" as const, value: randomBytes(8) };
    });

    const outcome = await storage.commit({ expected: head, mutations });
    head = committed(outcome);
    for (const mutation of mutations) {
      const id = bytesToHex(mutation.key);
      if (mutation.tag === "delete") model.delete(id);
      else
        model.set(id, {
          key: mutation.key.slice(),
          value: mutation.value.slice(),
        });
    }

    const expectedState = [...model.values()]
      .sort((left, right) => {
        const leftBytes = [...left.key];
        const rightBytes = [...right.key];
        const length = Math.min(leftBytes.length, rightBytes.length);
        for (let index = 0; index < length; index += 1) {
          const difference = (leftBytes[index] ?? 0) - (rightBytes[index] ?? 0);
          if (difference !== 0) return difference;
        }
        return leftBytes.length - rightBytes.length;
      })
      .map(({ key, value }) => [[...key], [...value]] as const);
    const actualState = (await collect((await storage.snapshot()).scan())).map(
      ({ key, value }) => [[...key], [...value]] as const,
    );

    assert.deepEqual(actualState, expectedState);
    revisions.push({ id: head.slice(), state: expectedState });
  }

  for (const revision of revisions.filter((_, index) => index % 11 === 0)) {
    const actual = (
      await collect((await storage.snapshot(revision.id)).scan())
    ).map(({ key, value }) => [[...key], [...value]] as const);
    assert.deepEqual(actual, revision.state);
  }
});

test("retains configured revisions and garbage-collects older history", async () => {
  const storage = createMemoryStorage({ clock: () => 80n });
  const revisions: RevisionId[] = [await storage.head()];

  for (let index = 0; index < 6; index += 1) {
    revisions.push(
      committed(
        await storage.commit({
          expected: revisions[revisions.length - 1] ?? new Uint8Array(),
          mutations: [
            {
              key: encodeKey(`key/${index}`),
              tag: "put",
              value: encodeUtf8(String(index)),
            },
          ],
        }),
      ),
    );
  }

  const retainedExplicitly = revisions[2];
  assert.ok(retainedExplicitly);
  const result = await storage.collectGarbage({
    keepLatest: 2,
    retain: [retainedExplicitly],
  });

  assert.ok(result.deletedBlocks > 0);
  assert.equal(result.retainedRevisions, 3);
  assert.equal((await collect(storage.history())).length, 2);
  assert.equal(
    decodeUtf8(
      (await (await storage.snapshot()).get(encodeKey("key/5"))) ??
        new Uint8Array(),
    ),
    "5",
  );
  assert.equal((await storage.revision(retainedExplicitly)).timestamp, 80n);
  const pruned = revisions[1];
  assert.ok(pruned);
  await assert.rejects(
    storage.revision(pruned),
    hasErrorTag("revision-not-found"),
  );
});

test("close is idempotent and closes storage-owned snapshots", async () => {
  const storage = createMemoryStorage();
  const snapshot = await storage.snapshot();

  await storage.close();
  await storage.close();

  await assert.rejects(storage.head(), hasErrorTag("closed"));
  await assert.rejects(snapshot.get(encodeKey("key")), hasErrorTag("closed"));
  assert.throws(() => snapshot.scan(), hasErrorTag("closed"));
});

test("revision metadata and history values satisfy the public shape", async () => {
  const storage = createMemoryStorage({ clock: () => 99n });
  const head = await storage.head();
  const values: RevisionInfo[] = await collect(storage.history(head));
  assert.equal(values[0]?.timestamp, 99n);
});
