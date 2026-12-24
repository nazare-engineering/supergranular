// Times the same tree operations in TypeScript, Wasm and the native program.
//
//     node blood/sqlite-spike/benchmark.mjs
//
// Every run uses a new SQLite file with the same settings: WAL and synchronous = FULL. The hosts
// take turns, and each figure is the median over all runs. "No SQLite" keeps blocks in a Map, so it
// shows the tree code alone. The native program is skipped where it can't run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bytesEqual } from "../../packages/storage/dist/bytes.js";
import { loadModule } from "../../packages/storage/dist/node.js";
import { hashBlock } from "../../packages/storage/dist/reference/hash.js";
import {
  decodePayload,
  encodePayload,
  payloadHash,
} from "../../packages/storage/dist/reference/payload.js";
import { SqlitePersistence } from "../../packages/storage/dist/reference/persistence-sqlite.js";
import {
  buildTree,
  mutateTree,
  replaceValue,
  scanTree,
  treeGet,
} from "../../packages/storage/dist/reference/prolly.js";
import {
  frameEdits,
  WasmEngine,
} from "../../packages/storage/dist/wasm-engine.js";

const ENTRIES = 10_000;
const RUNS = 5;
const dist = new URL("./dist/", import.meta.url);
const module = loadModule();

const encoder = new TextEncoder();
const hex = (bytes) => Buffer.from(bytes).toString("hex");
// Even numbers exist after loading, so odd ones are inserts.
const key = (i) => encoder.encode(`item/${String(i).padStart(8, "0")}`);
const value = (seed) =>
  Uint8Array.from({ length: 128 }, (_, i) => (i * 31 + seed * 7) & 0xff);
const put = (i, seed) => ({ key: key(i), value: value(seed) });
const at = (i, step) => ((i * step) % ENTRIES) * 2;

const repeat = (name, make, count = 30) =>
  Array.from({ length: count }, (_, i) => ({ name, ...make(i) }));

const operations = [
  {
    name: "load 10,000 entries",
    edits: Array.from({ length: ENTRIES }, (_, i) => put(i * 2, i)),
  },
  ...repeat("replace 1 value", (i) => ({ edits: [put(at(i, 137), i + 1)] })),
  ...repeat("insert 1 key", (i) => ({ edits: [put(at(i, 1231) + 1, i)] })),
  ...repeat("append 1 key", (i) => ({ edits: [put(ENTRIES * 2 + i, i)] })),
  ...repeat(
    "change 100 keys",
    (i) => ({
      edits: Array.from({ length: 100 }, (_, j) =>
        put(at(i * 100 + j, 7919) + (j % 2), i + j),
      ),
    }),
    10,
  ),
  ...repeat("get 1 value", (i) => ({ get: key(at(i, 3571)) })),
  ...repeat("scan 100 entries", (i) => ({ scan: key(at(i, 2411)) })),
];

/** Runs every operation. Returns the times in ms, and the root and bytes read as a check. */
async function measure(host) {
  const times = [];
  let root = null;
  let found = 0;
  for (const operation of operations) {
    const start = performance.now();
    if (operation.edits) root = await host.apply(root, operation.edits);
    else if (operation.get)
      found += (await host.get(root, operation.get)).length;
    else found += (await host.scan(root, operation.scan)).length;
    times.push(performance.now() - start);
  }
  return { times, result: `${hex(root)} ${found}` };
}

/** What StorageEngine.commit does to a tree, without its revisions. */
function typescript(readBlock, publish) {
  const read = async (hash) => {
    const data = await readBlock(hash);
    assert.ok(bytesEqual(hashBlock(data), hash));
    return data;
  };
  const readValue = async (encoded) => {
    const hash = payloadHash(encoded);
    return hash ? decodePayload(await read(hash)) : encoded.subarray(1);
  };
  return {
    async apply(root, edits) {
      const payloads = [];
      const last = new Map(edits.map((edit) => [hex(edit.key), edit]));
      const mutations = [...last.values()].map((edit) => {
        const encoded = encodePayload(edit.value);
        if (encoded.block) payloads.push(encoded.block);
        return { tag: "put", key: edit.key, value: encoded.value };
      });
      const [only] = mutations;
      const next = root
        ? (mutations.length === 1 &&
            (await replaceValue(root, only.key, only.value, read))) ||
          (await mutateTree(root, mutations, read))
        : buildTree(mutations);
      await publish(root, next.root, [...payloads, ...next.blocks]);
      return next.root;
    },
    get: async (root, k) => readValue(await treeGet(root, k, read)),
    async scan(root, lower) {
      const entries = [];
      const range = { lower: { key: lower, inclusive: true } };
      for await (const entry of scanTree(root, read, range, false, 100)) {
        entries.push({ key: entry.key, value: await readValue(entry.value) });
      }
      return entries;
    },
  };
}

function wasm(sql, transaction) {
  const store = new WasmEngine(module, sql, transaction);
  store.createTables();
  return {
    apply(root, edits) {
      const next = store.apply("tree", root, edits);
      assert.notEqual(typeof next, "string", next);
      return next;
    },
    get: (root, key) => store.get(root, key),
    scan: (root, lower) => store.scan(root, { lower, limit: 100 }),
  };
}

const inDirectory = (body) => async () => {
  const directory = mkdtempSync(join(tmpdir(), "supergranular-benchmark-"));
  try {
    return await body(join(directory, "supergranular.db"), directory);
  } finally {
    rmSync(directory, { recursive: true });
  }
};

const hosts = {
  "TypeScript, SQLite": inDirectory(async (path) => {
    const persistence = new SqlitePersistence({ path });
    const read = async (hash) => (await persistence.readBlocks([hash]))[0];
    const host = typescript(read, async (expected, next, blocks) => {
      assert.ok(
        await persistence.publish({ rootName: "tree", expected, next, blocks }),
      );
    });
    const measured = await measure(host);
    await persistence.close();
    return measured;
  }),

  "Blood Wasm, SQLite": inDirectory(async (path) => {
    const db = new DatabaseSync(path);
    db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON",
    );
    const statements = new Map();
    const prepare = (query) => {
      if (!statements.has(query)) statements.set(query, db.prepare(query));
      return statements.get(query);
    };
    const sql = {
      exec: (query) => db.exec(query),
      run: (query, a, b) => prepare(query).run(a, b).changes,
      get(query, a) {
        const row = prepare(query).get(a);
        return row && (row.data ?? row.hash ?? row.value);
      },
    };
    const host = wasm(sql, (body) => {
      db.exec("BEGIN IMMEDIATE");
      body();
      db.exec("COMMIT");
    });
    const measured = await measure(host);
    db.close();
    return measured;
  }),

  "Blood native, bsqlite": inDirectory(async (path, directory) => {
    const input = join(directory, "operations");
    writeFileSync(input, frameOperations());
    const program = new URL("supergranular-sqlite", dist).pathname;
    const output = execFileSync(program, ["bench", path, "tree", input], {
      encoding: "utf8",
      maxBuffer: 1 << 24,
    });
    const fields = output.trim().split(" ");
    const root = fields.pop();
    fields.pop(); // Bytes read, which the other hosts count as entries.
    return { times: fields.map((ns) => ns / 1e6), result: root };
  }),

  "TypeScript, no SQLite": async () => {
    const blocks = new Map();
    const read = async (hash) => blocks.get(hex(hash));
    return measure(
      typescript(read, async (_expected, _next, added) => {
        for (const { hash, data } of added) blocks.set(hex(hash), data);
      }),
    );
  },

  "Blood Wasm, no SQLite": async () => {
    const tables = { blocks: new Map(), roots: new Map() };
    const table = (query) =>
      query.includes("blocks") ? tables.blocks : tables.roots;
    return measure(
      wasm(
        {
          exec() {},
          run(query, a, b) {
            table(query).set(hex(a), b);
            return 1;
          },
          get: (query, a) =>
            query.includes("storage_metadata")
              ? Uint8Array.of(2) // The format version.
              : table(query).get(hex(a)),
        },
        (body) => body(),
      ),
    );
  },
};

function frameOperations() {
  return Buffer.concat(
    operations.flatMap(({ edits, get, scan }) => {
      const kind = edits ? 0 : get ? 1 : 2;
      const body = edits ? frameEdits(edits) : (get ?? scan);
      const header = Buffer.alloc(5);
      header.writeUInt32BE(1 + body.length);
      header[4] = kind;
      return [header, body];
    }),
  );
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};

if (process.platform !== "linux") {
  delete hosts["Blood native, bsqlite"];
}
const names = Object.keys(hosts);
const samples = new Map(names.map((name) => [name, new Map()]));
const results = new Map();
for (let run = 0; run < RUNS; run += 1) {
  // Start with a different host each time.
  for (let i = 0; i < names.length; i += 1) {
    const name = names[(i + run) % names.length];
    const { times, result } = await hosts[name]();
    assert.equal(times.length, operations.length);
    results.set(name, result);
    operations.forEach((operation, j) => {
      const byName = samples.get(name);
      if (!byName.has(operation.name)) byName.set(operation.name, []);
      byName.get(operation.name).push(times[j]);
    });
  }
}

const reads = new Set(
  [...results.values()].map((r) => r.split(" ")[1]).filter(Boolean),
);
assert.equal(reads.size, 1, "every host must read the same amount");
const roots = new Set([...results.values()].map((r) => r.split(" ")[0]));
assert.equal(roots.size, 1, "every host must end with the same root");

console.log(`${cpus()[0].model}, Node ${process.version}, ${RUNS} runs`);
console.log("Median ms per operation:\n");
console.log(`| Operation | ${names.join(" | ")} |`);
console.log(`|---|${names.map(() => "---:").join("|")}|`);
for (const operation of samples.get(names[0]).keys()) {
  const row = names.map((name) =>
    median(samples.get(name).get(operation)).toFixed(3),
  );
  console.log(`| ${operation} | ${row.join(" | ")} |`);
}
