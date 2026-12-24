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
import { SqlitePersistence } from "../../packages/storage/dist/persistence-sqlite.js";
import {
  createStore,
  frameBlocks,
  frameEdits,
  parseChanges,
  parseEntries,
} from "./host.mjs";
import { blockHash, patternBlock, scenarios } from "./scenarios.mjs";
import { treeScenarios } from "./tree-scenarios.mjs";

const dist = new URL("./dist/", import.meta.url);
const program = new URL("kbs-sqlite", dist).pathname;
const FAILED = {
  "failed -2": "database",
  "failed -3": "conflict",
  "failed -4": "missing-block",
  "failed -5": "bad-input",
  "failed -6": "corrupt",
};
const hex = (bytes) => Buffer.from(bytes).toString("hex");

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "kbs-sqlite-"));
  t.after(() => rmSync(directory, { recursive: true }));
  return directory;
}

/** Every call is a new process, so everything read back came from the file. */
function nativeStore(directory) {
  const db = join(directory, "kbs.db");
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
  return {
    apply(name, expected, edits) {
      const input = join(directory, "edits");
      writeFileSync(input, frameEdits(edits));
      const line = run("apply", db, name, orEmpty(expected), input);
      return /^[0-9a-f]{64}$/.test(line) ? Buffer.from(line, "hex") : line;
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
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
  const sql = {
    exec: (query) => db.exec(query),
    run: (query, a, b) => db.prepare(query).run(a, b).changes,
    get(query, a) {
      const row = db.prepare(query).get(a);
      return row && Object.values(row)[0];
    },
  };
  const store = createStore(module, sql, (body) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      body();
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  });
  store.createTables();
  return { store, close: () => db.close() };
}

describe("native program on bsqlite", { skip: !runs(program) }, () => {
  for (const [name, scenario] of Object.entries({
    ...scenarios,
    ...treeScenarios,
  })) {
    test(name, async (t) => {
      const directory = temporaryDirectory(t);
      const open = () => nativeStore(directory);
      await scenario({ open, reopen: open });
    });
  }

  test("shares a file with real SQLite and the TypeScript backend", async (t) => {
    const directory = temporaryDirectory(t);
    const path = join(directory, "kbs.db");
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

describe("Wasm on Node's SQLite", () => {
  const module = new WebAssembly.Module(
    readFileSync(new URL("kbs-sqlite.wasm", dist)),
  );

  test("imports only the four SQL functions", () => {
    assert.deepEqual(
      WebAssembly.Module.imports(module)
        .map((i) => `${i.module}.${i.name}`)
        .sort(),
      [
        "env.kbs_sql_exec",
        "env.kbs_sql_get",
        "env.kbs_sql_run",
        "env.kbs_sql_take",
      ],
    );
  });

  for (const [name, scenario] of Object.entries({
    ...scenarios,
    ...treeScenarios,
  })) {
    test(name, async (t) => {
      const path = join(temporaryDirectory(t), "kbs.db");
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
