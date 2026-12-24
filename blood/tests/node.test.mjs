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
import { SqlitePersistence } from "../../packages/storage/dist/reference/persistence-sqlite.js";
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
  test("imports only the four SQL functions", () => {
    assert.deepEqual(
      WebAssembly.Module.imports(module)
        .map((i) => `${i.module}.${i.name}`)
        .sort(),
      [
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
