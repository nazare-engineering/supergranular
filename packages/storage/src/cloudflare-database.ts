import type { Database } from "./storage.js";

/** The part of `ctx.storage` that is used. The object's class must use SQLite. */
export interface DurableObjectSqlite {
  readonly sql: {
    // biome-ignore lint/suspicious/noExplicitAny: matches Cloudflare's own type.
    exec(query: string, ...bindings: any[]): SqliteCursor;
  };
  transactionSync<T>(body: () => T): T;
}

export interface SqliteCursor {
  toArray(): unknown[];
  raw(): Iterable<unknown[]>;
}

/** A Durable Object's SQLite, as `createStorage` wants it. */
export function openDatabase(storage: DurableObjectSqlite): Database {
  const first = (query: string, ...bindings: unknown[]) => {
    const [row] = [...storage.sql.exec(query, ...bindings).raw()];
    return row?.[0];
  };
  return {
    sql: {
      exec: (query) => void storage.sql.exec(query).toArray(),
      run(query, a, b) {
        storage.sql.exec(query, buffer(a), buffer(b)).toArray();
        return Number(first("SELECT changes()"));
      },
      get(query, a) {
        const value = first(query, buffer(a));
        if (value === undefined) return undefined;
        if (value instanceof ArrayBuffer) return new Uint8Array(value);
        throw new Error("expected a BLOB");
      },
    },
    transaction: (body) => storage.transactionSync(body),
    // The object owns its database, so there is nothing to close.
    close() {},
  };
}

/** Durable Objects bind an ArrayBuffer, not a view of one. */
const buffer = (bytes: Uint8Array) => bytes.slice().buffer;
