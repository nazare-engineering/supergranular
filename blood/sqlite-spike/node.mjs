// `openStorage` and `createMemoryStorage` for Node, with the Blood engine on node:sqlite.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { StorageException } from "../../packages/storage/dist/errors.js";
import { createStorage } from "./storage.mjs";

const module = new WebAssembly.Module(
  readFileSync(new URL("dist/supergranular-sqlite.wasm", import.meta.url)),
);

export async function openStorage({ path, clock }) {
  return open(path, clock);
}

export function createMemoryStorage({ clock } = {}) {
  return open(":memory:", clock);
}

function open(path, clock) {
  let database;
  try {
    database = openDatabase(path);
    return createStorage(module, database, { clock });
  } catch (error) {
    database?.close();
    if (error instanceof StorageException) throw error;
    throw new StorageException(
      { tag: "io", message: error.message },
      error.message,
    );
  }
}

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);
  const file = db.location();
  return {
    sql: connect(db),
    transaction(body) {
      db.exec("BEGIN IMMEDIATE");
      try {
        body();
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => db.close(),
    // A private in-memory database can't have a second connection.
    ...(file ? { openView: () => openView(file) } : {}),
  };
}

function openView(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    db.prepare("SELECT hash FROM roots").get(); // The first read fixes what this connection sees.
  } catch (error) {
    db.close();
    throw error;
  }
  return { sql: connect(db), close: () => db.close() };
}

function connect(db) {
  const statements = new Map();
  const prepare = (query) => {
    let statement = statements.get(query);
    if (!statement) {
      statement = db.prepare(query);
      statements.set(query, statement);
    }
    return statement;
  };
  return {
    exec: (query) => db.exec(query),
    run: (query, a, b) => prepare(query).run(a, b).changes,
    get(query, a) {
      const row = prepare(query).get(a);
      return row && Object.values(row)[0];
    },
  };
}
