// Storage on Node's built-in SQLite.
import { readFileSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  type Connection,
  createStorage,
  type Database,
  type StorageOptions,
  translate,
} from "./storage.js";
import type { Storage } from "./types.js";
import type { Sql, WasmModule } from "./wasm-engine.js";

export interface OpenStorageOptions extends StorageOptions {
  readonly path: string;
}

export type MemoryStorageOptions = StorageOptions;

export async function openStorage({
  path,
  ...options
}: OpenStorageOptions): Promise<Storage> {
  return open(path, options);
}

export function createMemoryStorage(
  options: MemoryStorageOptions = {},
): Storage {
  return open(":memory:", options);
}

let compiled: WasmModule | undefined;

/** Compiles the engine on first use. */
export function loadModule(): WasmModule {
  compiled ??= new WebAssembly.Module(
    readFileSync(new URL("../wasm/storage.wasm", import.meta.url)),
  );
  return compiled;
}

function open(path: string, options: StorageOptions): Storage {
  return translate(() => {
    const database = openDatabase(path);
    try {
      return createStorage(loadModule(), database, options);
    } catch (error) {
      database.close();
      throw error;
    }
  });
}

export function openDatabase(path: string): Database {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  const file = db.location();
  return {
    sql: connect(db),
    transaction(body) {
      // A deferred WAL transaction keeps preparation on a stable read
      // snapshot. SQLite refuses the first write if that snapshot is stale.
      // Replay the engine operation once under the writer lock, rechecking
      // the head (or remarking for GC) against the latest committed state.
      for (const begin of ["BEGIN", "BEGIN IMMEDIATE"]) {
        db.exec(begin);
        try {
          body();
          db.exec("COMMIT");
          return;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          const reason =
            error instanceof Error ? (error.cause ?? error) : error;
          if (
            begin === "BEGIN" &&
            reason instanceof Error &&
            "errcode" in reason &&
            (reason.errcode === 517 || reason.errcode === 5)
          )
            continue;
          throw error;
        }
      }
    },
    close: () => db.close(),
    // A private in-memory database can't have a second connection.
    ...(file ? { openView: () => openView(file) } : {}),
  };
}

function openView(file: string): Connection {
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

function connect(db: DatabaseSync): Sql {
  const statements = new Map<string, StatementSync>();
  const prepare = (query: string) => {
    let statement = statements.get(query);
    if (!statement) {
      statement = db.prepare(query);
      statements.set(query, statement);
    }
    return statement;
  };
  return {
    exec: (query) => db.exec(query),
    run: (query, a, b) => Number(prepare(query).run(a, b).changes),
    get(query, a) {
      const row = prepare(query).get(a);
      return row && blob(Object.values(row)[0]);
    },
  };
}

function blob(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new Error("expected a BLOB");
}
