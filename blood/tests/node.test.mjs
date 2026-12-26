// Runs the scenarios natively on bsqlite, and as Wasm on Node's SQLite.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { bytesEqual } from "../../packages/storage/dist/bytes.js";
import {
  createMemoryStorage,
  loadModule,
  openDatabase,
  openStorage,
} from "../../packages/storage/dist/node.js";
import { openStorage as openTypeScript } from "../../packages/storage/dist/reference/index.js";
import { encodePayload } from "../../packages/storage/dist/reference/payload.js";
import { SqlitePersistence } from "../../packages/storage/dist/reference/persistence-sqlite.js";
import { buildTree } from "../../packages/storage/dist/reference/prolly.js";
import { createStorage } from "../../packages/storage/dist/storage.js";
import {
  frameBlocks,
  frameEdits,
  parseChanges,
  parseEntries,
  parseHistory,
  WasmEngine,
} from "../../packages/storage/dist/wasm-engine.js";
import { engineScenarios, withEngine } from "./engine-scenarios.mjs";
import { blockHash, patternBlock, scenarios } from "./scenarios.mjs";
import { matchesTypeScript } from "./storage-scenarios.mjs";
import { treeScenarios } from "./tree-scenarios.mjs";

const dist = new URL("./dist/", import.meta.url);
const program = new URL("supergranular-sqlite", dist).pathname;
const FAILED = {
  "failed -2": "database",
  "failed -3": "conflict",
  "failed -4": "missing-block",
  "failed -5": "bad-input",
  "failed -6": "corrupt",
  "failed -7": "revision-not-found",
  "failed -8": "unsupported-format",
};
const hex = (bytes) => Buffer.from(bytes).toString("hex");

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "supergranular-sqlite-"));
  t.after(() => rmSync(directory, { recursive: true }));
  return directory;
}

/** Every call is a new process, so everything read back came from the file. */
function nativeStore(directory) {
  const db = join(directory, "supergranular.db");
  const run = (...args) => {
    const { status, stdout, stderr } = spawnSync(program, args, {
      encoding: "utf8",
    });
    const line = stdout.trim();
    if (status === 0) return line;
    const failure = FAILED[line];
    if (!failure || failure === "database") {
      throw new Error(`${args[0]}: exit ${status}: ${line} ${stderr}`);
    }
    return failure;
  };
  run("create", db);
  const orEmpty = (bytes) => (bytes?.length ? hex(bytes) : "-");
  const output = join(directory, "output");
  const read = (...args) => {
    const line = run(...args, output);
    if (line === "none") return null;
    assert.equal(line, "ok");
    return readFileSync(output);
  };
  const hash = (line) =>
    /^[0-9a-f]{64}$/.test(line) ? Buffer.from(line, "hex") : line;
  return {
    openHead: (timestamp) => hash(run("open", db, String(timestamp))),
    commit(expected, edits, metadata, timestamp) {
      const input = join(directory, "edits");
      writeFileSync(input, frameEdits(edits));
      let metadataFile = "-";
      if (metadata) {
        metadataFile = join(directory, "metadata");
        writeFileSync(metadataFile, metadata);
      }
      return hash(
        run(
          "commit",
          db,
          hex(expected),
          input,
          metadataFile,
          String(timestamp),
        ),
      );
    },
    history(from, limit = 2 ** 32) {
      const line = run("history", db, hex(from), String(limit), output);
      return line === "ok" ? parseHistory(readFileSync(output)) : line;
    },
    collectGarbage({
      keepLatest = 2n ** 64n - 1n,
      retain = [],
      pinned = [],
    } = {}) {
      const lists = [retain, pinned].map((x) => orEmpty(Buffer.concat(x)));
      const line = run("gc", db, String(keepLatest), ...lists);
      const counts = line.split(" ").map(Number);
      if (counts.length !== 4) return line;
      const [deletedBlocks, retainedBlocks, retainedRevisions, scannedBlocks] =
        counts;
      return {
        deletedBlocks,
        retainedBlocks,
        retainedRevisions,
        scannedBlocks,
      };
    },
    apply(name, expected, edits) {
      const input = join(directory, "edits");
      writeFileSync(input, frameEdits(edits));
      return hash(run("apply", db, name, orEmpty(expected), input));
    },
    get: (root, key) => read("get", db, hex(root), orEmpty(key)),
    scan(root, { lower, upper, reverse = false, limit = 2 ** 32 - 1 } = {}) {
      const direction = reverse ? "reverse" : "forward";
      return parseEntries(
        read(
          "scan",
          db,
          hex(root),
          orEmpty(lower),
          orEmpty(upper),
          direction,
          String(limit),
        ),
      );
    },
    diff: (from, to, { lower, upper } = {}) =>
      parseChanges(
        read("diff", db, hex(from), hex(to), orEmpty(lower), orEmpty(upper)),
      ),
    readRoot(name) {
      const line = run("root", db, name);
      return line === "none" ? null : Buffer.from(line, "hex");
    },
    readBlock(hash) {
      return read("block", db, hex(hash));
    },
    publish(name, expected, next, blocks) {
      const input = join(directory, "blocks");
      writeFileSync(input, frameBlocks(blocks));
      return run(
        "publish",
        db,
        name,
        expected ? hex(expected) : "-",
        hex(next),
        input,
      );
    },
  };
}

function wasmStore(module, path) {
  const { sql, transaction, close } = openDatabase(path);
  const store = new WasmEngine(module, sql, transaction);
  store.createTables();
  return { store: withEngine(store, transaction), close };
}

/** Makes a store with 20,001 unused blocks, which takes three batches to delete. */
async function storeWithGarbage(path) {
  const storage = await openStorage({ path });
  await storage.commit({
    expected: await storage.head(),
    mutations: [{ tag: "put", key: Uint8Array.of(1), value: Uint8Array.of(2) }],
  });
  await storage.close();
  const db = new DatabaseSync(path);
  db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20001)
    INSERT INTO blocks SELECT randomblob(32), x'00' FROM n
  `);
  db.close();
}

function countBlocks(path) {
  const db = new DatabaseSync(path);
  const { n } = db.prepare("SELECT count(*) AS n FROM blocks").get();
  db.close();
  return n;
}

const collected = {
  deletedBlocks: 20_001,
  retainedBlocks: 4,
  retainedRevisions: 2,
  scannedBlocks: 20_005,
};

describe("native program on bsqlite", { skip: !runs(program) }, () => {
  for (const [name, scenario] of Object.entries({
    ...scenarios,
    ...treeScenarios,
    ...engineScenarios,
  })) {
    test(name, async (t) => {
      const directory = temporaryDirectory(t);
      const open = () => nativeStore(directory);
      await scenario({ open, reopen: open });
    });
  }

  test("deletes garbage in several batches", async (t) => {
    const directory = temporaryDirectory(t);
    const path = join(directory, "supergranular.db");
    await storeWithGarbage(path);
    assert.deepEqual(nativeStore(directory).collectGarbage(), collected);
    assert.equal(countBlocks(path), 4);
  });

  test("shares a file with real SQLite and the TypeScript backend", async (t) => {
    const directory = temporaryDirectory(t);
    const path = join(directory, "supergranular.db");
    const blocks = [1, 2, 3].map((seed) => patternBlock(5000, seed));
    const [a, b, c] = await Promise.all(blocks.map(blockHash));

    assert.equal(
      nativeStore(directory).publish("head", null, a, [blocks[0]]),
      "ok",
    );

    const typescript = new SqlitePersistence({ path });
    assert.deepEqual(hex(await typescript.readRoot("head")), hex(a));
    assert.equal(
      await typescript.publish({
        rootName: "head",
        expected: a,
        next: b,
        blocks: [{ hash: b, data: blocks[1] }],
      }),
      true,
    );
    await typescript.close();

    const native = nativeStore(directory);
    assert.equal(hex(native.readRoot("head")), hex(b));
    assert.equal(hex(native.readBlock(b)), hex(blocks[1]));
    assert.equal(native.publish("head", b, c, [blocks[2]]), "ok");

    const sqlite = new DatabaseSync(path);
    t.after(() => sqlite.close());
    assert.equal(
      sqlite.prepare("PRAGMA integrity_check").get().integrity_check,
      "ok",
    );
    assert.equal(sqlite.prepare("PRAGMA foreign_key_check").all().length, 0);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM blocks").get().n, 3);
  });
});

const module = loadModule();

describe("Wasm on Node's SQLite", () => {
  test("imports only SQL and output callbacks", () => {
    assert.deepEqual(
      WebAssembly.Module.imports(module)
        .map((i) => `${i.module}.${i.name}`)
        .sort(),
      [
        "env.supergranular_output",
        "env.supergranular_sql_exec",
        "env.supergranular_sql_get",
        "env.supergranular_sql_run",
        "env.supergranular_sql_take",
      ],
    );
  });

  for (const [name, scenario] of Object.entries({
    ...scenarios,
    ...treeScenarios,
    ...engineScenarios,
  })) {
    test(name, async (t) => {
      const path = join(temporaryDirectory(t), "supergranular.db");
      let current;
      const open = () => {
        current?.close();
        current = wasmStore(module, path);
        return current.store;
      };
      await scenario({ open, reopen: open });
      current.close();
    });
  }
});

describe("Storage interface on the Wasm engine", () => {
  const value = Uint8Array.of(1);

  test("matches TypeScript on a file", async (t) => {
    const path = join(temporaryDirectory(t), "supergranular.db");
    await matchesTypeScript(await openStorage({ path }));
  });

  test("matches TypeScript in memory, without a second connection", async () => {
    await matchesTypeScript(createMemoryStorage());
  });

  test("takes turns with TypeScript on one file", async (t) => {
    const path = join(temporaryDirectory(t), "supergranular.db");
    const stores = [
      await openTypeScript({ path }),
      await openStorage({ path }),
    ];
    let expected = await stores[0].head();
    for (let i = 0; i < 6; i += 1) {
      const outcome = await stores[i % 2].commit({
        expected,
        mutations: [{ tag: "put", key: Uint8Array.of(i), value }],
      });
      assert.equal(outcome.tag, "committed");
      expected = outcome.revision;
    }
    for (const store of stores) {
      assert.deepEqual(await store.head(), expected);
      const snapshot = await store.snapshot();
      for (let i = 0; i < 6; i += 1)
        assert.deepEqual(await snapshot.get(Uint8Array.of(i)), value);
      snapshot.close();
    }
    await stores[1].collectGarbage({ keepLatest: 2 });
    let revisions = 0;
    for await (const _ of stores[0].history()) revisions += 1;
    assert.equal(revisions, 2);
    for (const store of stores) await store.close();
  });

  test("deletes garbage in several batches", async (t) => {
    const path = join(temporaryDirectory(t), "supergranular.db");
    await storeWithGarbage(path);
    const storage = await openStorage({ path });
    assert.deepEqual(await storage.collectGarbage(), collected);
    const snapshot = await storage.snapshot();
    assert.deepEqual(await snapshot.get(Uint8Array.of(1)), Uint8Array.of(2));
    await storage.close();
    assert.equal(countBlocks(path), 4);
  });

  test("reports a changed tree block as corruption", async (t) => {
    const path = join(temporaryDirectory(t), "supergranular.db");
    const storage = await openStorage({ path });
    await storage.commit({
      expected: await storage.head(),
      mutations: [{ tag: "put", key: value, value }],
    });
    const { root } = await storage.revision(await storage.head());
    const db = new DatabaseSync(path);
    // Still a valid leaf, but with another value.
    db.prepare(
      "UPDATE blocks SET data = CAST(substr(data, 1, length(data) - 1) || x'02' AS BLOB) WHERE hash = ?",
    ).run(root);
    db.close();
    const snapshot = await storage.snapshot();
    const corrupt = (error) => error.storageError?.tag === "corruption";
    await assert.rejects(snapshot.get(value), corrupt);
    await assert.rejects(storage.collectGarbage(), corrupt);
    await storage.close();
  });

  test("reads a tree shared by many revisions once when collecting", async () => {
    const database = openDatabase(":memory:");
    let watched;
    let reads = 0;
    const { get } = database.sql;
    database.sql.get = (query, a) => {
      if (watched && bytesEqual(a, watched) && query.includes("data"))
        reads += 1;
      return get(query, a);
    };
    const storage = createStorage(module, database);
    const commit = async (mutations) =>
      storage.commit({ expected: await storage.head(), mutations });
    const { revision } = await commit([{ tag: "put", key: value, value }]);
    for (let i = 0; i < 5; i += 1) await commit([]);
    watched = (await storage.revision(revision)).root;
    assert.equal((await storage.collectGarbage()).retainedRevisions, 7);
    assert.equal(reads, 1);
    await storage.close();
  });
});

/** False only where the Linux program can't run, such as macOS. CI must always run it. */
function runs(path) {
  if (process.env.CI) return true;
  if (!existsSync(path)) return false;
  try {
    execFileSync(path, { stdio: "ignore" });
  } catch (error) {
    return error.status === 2; // Our own usage error.
  }
  return true;
}

describe("incremental storage regressions", () => {
  const key = (i) => new TextEncoder().encode(String(i).padStart(8, "0"));
  const put = (i, value) => ({ tag: "put", key: key(i), value });
  async function commit(store, mutations) {
    const result = await store.commit({
      expected: await store.head(),
      mutations,
    });
    assert.equal(result.tag, "committed");
    return result.revision;
  }

  test("mixed edits, root collapse and tail growth match canonical full builds", async (t) => {
    const store = createMemoryStorage();
    t.after(() => store.close());
    const entries = new Map();
    const replace = (i) => put(i, key(i + 1));
    const remove = (i) => ({ tag: "delete", key: key(i) });
    const batch = (count, fn) => Array.from({ length: count }, (_, i) => fn(i));
    for (const mutations of [
      batch(15000, (i) => replace(i * 2)),
      batch(1900, (i) => (i % 3 ? replace(i * 7 + 1) : remove(i * 8))),
      batch(1500, (i) => replace(30000 + i)),
      batch(31000, remove),
      batch(499, (i) => remove(i + 31000)),
      [remove(31499)],
      batch(4096, replace),
    ]) {
      for (const mutation of mutations) {
        const id = new TextDecoder().decode(mutation.key);
        if (mutation.tag === "delete") entries.delete(id);
        else
          entries.set(id, {
            key: mutation.key,
            value: encodePayload(mutation.value).value,
          });
      }
      const expected = buildTree(
        [...entries.keys()].sort().map((k) => entries.get(k)),
      );
      const revision = await commit(store, mutations);
      assert.deepEqual((await store.revision(revision)).root, expected.root);
    }
  });

  test("localized batches, tail splits and append diffs avoid full traversals", async (t) => {
    const db = openDatabase(":memory:");
    const get = db.sql.get;
    let reads = 0;
    db.sql.get = (...args) => {
      reads++;
      return get(...args);
    };
    const store = createStorage(module, db);
    t.after(() => store.close());
    const value = new Uint8Array(128);
    const entries = Array.from({ length: 20000 }, (_, i) => put(i, value));
    await commit(store, entries);
    value[0]++;
    reads = 0;
    let head = await commit(store, entries.slice(0, 33));
    assert.ok(reads < 20, String(reads));
    for (let i = 20000; i < 20070; i++) {
      reads = 0;
      const next = await commit(store, [put(i, value)]);
      assert.ok(reads < 20, String(reads));
      reads = 0;
      const changes = await Array.fromAsync(store.diff(head, next));
      assert.deepEqual(changes, [{ tag: "added", key: key(i), after: value }]);
      assert.ok(reads < 40, String(reads));
      head = next;
    }
    reads = 0;
    await store.collectGarbage({ keepLatest: 1 });
    assert.ok(reads < 1000, String(reads));
  });

  test("large results run once and contains skips external values", async (t) => {
    const db = openDatabase(":memory:");
    const get = db.sql.get;
    let reads = 0;
    db.sql.get = (...args) => {
      reads++;
      return get(...args);
    };
    const store = createStorage(module, db);
    t.after(() => store.close());
    const value = new Uint8Array(1024 * 1024);
    await commit(store, [put(0, value)]);
    const snap = await store.snapshot();
    reads = 0;
    assert.equal(await snap.has(key(0)), true);
    assert.equal(reads, 1);
    reads = 0;
    assert.deepEqual(await snap.get(key(0)), value);
    assert.equal(reads, 2);
    reads = 0;
    assert.deepEqual(await Array.fromAsync(snap.scan()), [
      { key: key(0), value },
    ]);
    assert.equal(reads, 2);
    snap.close();
  });

  test("paged history, diff and scans survive repeated in-memory GC", async (t) => {
    const store = createMemoryStorage();
    t.after(() => store.close());
    const items = Array.from({ length: 400 }, (_, i) =>
      put(i, new Uint8Array(1024).fill(i)),
    );
    const first = await commit(store, items);
    const last = await commit(
      store,
      items.map((_, i) => put(i, new Uint8Array(1024).fill(i + 1))),
    );
    for (let i = 0; i < 140; i++) await commit(store, []);
    const history = store.history()[Symbol.asyncIterator]();
    const diff = store.diff(first, last)[Symbol.asyncIterator]();
    const snap = await store.snapshot(first);
    assert.equal((await history.next()).done, false);
    assert.equal((await diff.next()).done, false);
    await commit(
      store,
      items.map(({ key }) => ({ tag: "delete", key })),
    );
    await store.collectGarbage({ keepLatest: 1 });
    await store.collectGarbage({ keepLatest: 1 });
    await assert.rejects(
      store.revision(last),
      (e) => e.storageError.tag === "revision-not-found",
    );
    assert.equal((await Array.fromAsync(history)).length, 142);
    const changes = await Array.fromAsync(diff);
    assert.equal(changes.length, 399);
    for (const [i, change] of changes.entries()) {
      assert.deepEqual(change.key, key(i + 1));
      assert.deepEqual(change.before, items[i + 1].value);
      assert.equal(change.after[0], (i + 2) % 256);
    }
    for (const reverse of [true, false]) {
      const actual = await Array.fromAsync(snap.scan({ reverse, limit: 350 }));
      const expected = reverse ? items.toReversed() : items;
      assert.deepEqual(
        actual,
        expected.slice(0, 350).map(({ key, value }) => ({ key, value })),
      );
    }
    snap.close();
    assert.ok((await store.collectGarbage()).deletedBlocks > 0);
  });

  test("a concurrent WAL commit during preparation returns conflict", async (t) => {
    const path = join(temporaryDirectory(t), "race.db");
    const db = openDatabase(path);
    const other = openDatabase(path);
    const engine = new WasmEngine(module, other.sql, other.transaction);
    const store = createStorage(module, db);
    try {
      const expected = await store.head();
      const run = db.sql.run;
      let winner;
      db.sql.run = (...args) => {
        if (!winner)
          other.transaction(() => {
            winner = engine.commit(expected, [], undefined, 123n);
          });
        return run(...args);
      };
      const result = await store.commit({
        expected,
        mutations: [put(1, key(2))],
      });
      assert.deepEqual(result, { tag: "conflict", head: winner });
      assert.deepEqual(await store.head(), winner);
    } finally {
      await store.close();
      other.close();
    }
  });
});
