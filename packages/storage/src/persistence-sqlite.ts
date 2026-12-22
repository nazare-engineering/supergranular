import { DatabaseSync } from "node:sqlite";
import { bytesEqual, bytesToHex, copyBytes } from "./bytes.js";
import { StorageException } from "./errors.js";
import type {
  GarbageCollectingPersistence,
  Publication,
  RootReference,
} from "./persistence.js";
import type { Bytes, Hash } from "./types.js";

const FORMAT_VERSION = Uint8Array.of(1);

export interface SqlitePersistenceOptions {
  readonly path: string;
}

export class SqlitePersistence implements GarbageCollectingPersistence {
  readonly #database!: DatabaseSync;
  #closed = false;

  constructor(options: SqlitePersistenceOptions) {
    try {
      this.#database = new DatabaseSync(options.path);
      this.#database.exec("PRAGMA journal_mode = WAL");
      this.#database.exec("PRAGMA synchronous = FULL");
      this.#database.exec("PRAGMA foreign_keys = ON");
      this.#database.exec("PRAGMA busy_timeout = 5000");
      this.#database.exec(`
        CREATE TABLE IF NOT EXISTS blocks (
          hash BLOB PRIMARY KEY NOT NULL,
          data BLOB NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS roots (
          name TEXT PRIMARY KEY NOT NULL,
          hash BLOB NOT NULL,
          FOREIGN KEY (hash) REFERENCES blocks(hash)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS storage_metadata (
          key TEXT PRIMARY KEY NOT NULL,
          value BLOB NOT NULL
        ) WITHOUT ROWID;
      `);
      this.#validateFormat();
    } catch (error) {
      if (this.#database?.isOpen) this.#database.close();
      throw translateSqliteError(error);
    }
  }

  async readRoot(name: string): Promise<Hash | null> {
    this.#assertOpen();
    try {
      const row = this.#database
        .prepare("SELECT hash FROM roots WHERE name = ?")
        .get(name) as { hash?: unknown } | undefined;
      return row?.hash === undefined ? null : copyBytes(asBytes(row.hash));
    } catch (error) {
      throw translateSqliteError(error);
    }
  }

  async readBlocks(
    hashes: readonly Hash[],
  ): Promise<readonly (Bytes | null)[]> {
    this.#assertOpen();
    try {
      const statement = this.#database.prepare(
        "SELECT data FROM blocks WHERE hash = ?",
      );
      return hashes.map((hash) => {
        const row = statement.get(hash) as { data?: unknown } | undefined;
        return row?.data === undefined ? null : copyBytes(asBytes(row.data));
      });
    } catch (error) {
      throw translateSqliteError(error);
    }
  }

  async publish(publication: Publication): Promise<boolean> {
    this.#assertOpen();
    try {
      this.#database.exec("BEGIN IMMEDIATE");
      const current = this.#readRootInTransaction(publication.rootName);
      if (!sameNullableHash(current, publication.expected)) {
        this.#database.exec("ROLLBACK");
        return false;
      }

      const readBlock = this.#database.prepare(
        "SELECT data FROM blocks WHERE hash = ?",
      );
      const insertBlock = this.#database.prepare(
        "INSERT INTO blocks(hash, data) VALUES (?, ?)",
      );
      for (const block of publication.blocks) {
        const row = readBlock.get(block.hash) as { data?: unknown } | undefined;
        if (row?.data !== undefined) {
          if (!bytesEqual(asBytes(row.data), block.data)) {
            throw new StorageException(
              { tag: "corruption" },
              "hash collision or inconsistent block",
            );
          }
        } else {
          insertBlock.run(block.hash, block.data);
        }
      }

      const nextExists = readBlock.get(publication.next);
      if (!nextExists) {
        throw new StorageException(
          { tag: "corruption" },
          "published root block is missing",
        );
      }
      this.#database
        .prepare(
          "INSERT INTO roots(name, hash) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET hash = excluded.hash",
        )
        .run(publication.rootName, publication.next);
      this.#database.exec("COMMIT");
      return true;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw translateSqliteError(error);
    }
  }

  async listRoots(): Promise<readonly RootReference[]> {
    this.#assertOpen();
    try {
      return this.#listRootsInTransaction();
    } catch (error) {
      throw translateSqliteError(error);
    }
  }

  async listBlocks(): Promise<readonly Hash[]> {
    this.#assertOpen();
    try {
      const rows = this.#database
        .prepare("SELECT hash FROM blocks ORDER BY hash")
        .all() as Array<{
        hash: unknown;
      }>;
      return rows.map(({ hash }) => copyBytes(asBytes(hash)));
    } catch (error) {
      throw translateSqliteError(error);
    }
  }

  async sweepUnreachable(
    reachable: readonly Hash[],
    expectedRoots: readonly RootReference[],
  ): Promise<number | null> {
    this.#assertOpen();
    try {
      this.#database.exec("BEGIN IMMEDIATE");
      if (!rootsEqual(this.#listRootsInTransaction(), expectedRoots)) {
        this.#database.exec("ROLLBACK");
        return null;
      }

      const retained = new Set(reachable.map(bytesToHex));
      const blocks = this.#database
        .prepare("SELECT hash FROM blocks")
        .all() as Array<{
        hash: unknown;
      }>;
      const statement = this.#database.prepare(
        "DELETE FROM blocks WHERE hash = ?",
      );
      let deleted = 0;
      for (const { hash } of blocks) {
        const bytes = asBytes(hash);
        if (!retained.has(bytesToHex(bytes))) {
          statement.run(bytes);
          deleted += 1;
        }
      }
      this.#database.exec("COMMIT");
      return deleted;
    } catch (error) {
      if (this.#database.isTransaction) this.#database.exec("ROLLBACK");
      throw translateSqliteError(error);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#database.close();
    } catch (error) {
      throw translateSqliteError(error);
    }
  }

  #validateFormat(): void {
    const statement = this.#database.prepare(
      "SELECT value FROM storage_metadata WHERE key = 'format-version'",
    );
    const row = statement.get() as { value?: unknown } | undefined;
    if (row?.value === undefined) {
      this.#database
        .prepare(
          "INSERT INTO storage_metadata(key, value) VALUES ('format-version', ?)",
        )
        .run(FORMAT_VERSION);
      return;
    }
    if (!bytesEqual(asBytes(row.value), FORMAT_VERSION)) {
      throw new StorageException({ tag: "unsupported-format" });
    }
  }

  #listRootsInTransaction(): RootReference[] {
    const rows = this.#database
      .prepare("SELECT name, hash FROM roots ORDER BY name")
      .all() as Array<{ hash: unknown; name: unknown }>;
    return rows.map(({ hash, name }) => {
      if (typeof name !== "string") {
        throw new StorageException({ tag: "corruption" }, "expected root name");
      }
      return { hash: copyBytes(asBytes(hash)), name };
    });
  }

  #readRootInTransaction(name: string): Hash | null {
    const row = this.#database
      .prepare("SELECT hash FROM roots WHERE name = ?")
      .get(name) as { hash?: unknown } | undefined;
    return row?.hash === undefined ? null : asBytes(row.hash);
  }

  #assertOpen(): void {
    if (this.#closed) throw new StorageException({ tag: "closed" });
  }
}

function asBytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new StorageException({ tag: "corruption" }, "expected SQLite BLOB");
  }
  return value;
}

function sameNullableHash(left: Hash | null, right: Hash | null): boolean {
  if (!left || !right) return left === right;
  return bytesEqual(left, right);
}

function rootsEqual(
  left: readonly RootReference[],
  right: readonly RootReference[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (root, index) =>
        root.name === right[index]?.name &&
        bytesEqual(root.hash, right[index]?.hash ?? new Uint8Array()),
    )
  );
}

function translateSqliteError(error: unknown): StorageException {
  if (error instanceof StorageException) return error;
  return new StorageException(
    {
      tag: "io",
      message: error instanceof Error ? error.message : String(error),
    },
    error instanceof Error ? error.message : String(error),
  );
}
