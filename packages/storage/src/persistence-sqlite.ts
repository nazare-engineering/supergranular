import { DatabaseSync, type StatementSync } from "node:sqlite";
import { bytesEqual, bytesToHex, copyBytes } from "./bytes.js";
import { StorageException } from "./errors.js";
import type {
  GarbageCollectingPersistence,
  Publication,
  RootReference,
} from "./persistence.js";
import type { Bytes, Hash } from "./types.js";

const FORMAT_VERSION = Uint8Array.of(1);
const EXPERIMENTAL_FORMAT = Uint8Array.of(255, 1);

export interface SqlitePersistenceOptions {
  readonly path: string;
  readonly experimentalPayloads?: boolean;
}

export class SqlitePersistence implements GarbageCollectingPersistence {
  readonly experimentalPayloads: boolean;
  readonly #database!: DatabaseSync;
  readonly #selectRoot!: StatementSync;
  readonly #selectBlock!: StatementSync;
  readonly #insertBlock!: StatementSync;
  readonly #setRoot!: StatementSync;
  #closed = false;

  constructor(options: SqlitePersistenceOptions) {
    this.experimentalPayloads = options.experimentalPayloads === true;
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
      this.#selectRoot = this.#database.prepare(
        "SELECT hash FROM roots WHERE name = ?",
      );
      this.#selectBlock = this.#database.prepare(
        "SELECT data FROM blocks WHERE hash = ?",
      );
      this.#insertBlock = this.#database.prepare(
        "INSERT INTO blocks(hash, data) VALUES (?, ?)",
      );
      this.#setRoot = this.#database.prepare(
        "INSERT INTO roots(name, hash) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET hash = excluded.hash",
      );
    } catch (error) {
      if (this.#database?.isOpen) this.#database.close();
      throw translateSqliteError(error);
    }
  }

  openView() {
    this.#assertOpen();
    const path = this.#database.location();
    let reader: DatabaseSync | undefined;
    try {
      if (!path) {
        // Private :memory: databases cannot be opened by a second connection.
        const head = this.#readRootInTransaction("head");
        if (!head) throw new StorageException({ tag: "corruption" });
        const blocks = new Map(
          this.#database
            .prepare("SELECT hash,data FROM blocks")
            .all()
            .map((r) => [bytesToHex(asBytes(r.hash)), asBytes(r.data)]),
        );
        return {
          head,
          read: (h: Hash) => blocks.get(bytesToHex(h))?.slice(),
          close: () => blocks.clear(),
        };
      }
      reader = new DatabaseSync(path, { readOnly: true });
      reader.exec("BEGIN");
      // This first SELECT fixes the WAL end mark before resolving the revision.
      const head = asBytes(
        reader.prepare("SELECT hash FROM roots WHERE name='head'").get()?.hash,
      );
      const stmt = reader.prepare("SELECT data FROM blocks WHERE hash=?");
      return {
        head,
        read: (h: Hash) => {
          const row = stmt.get(h);
          return row && asBytes(row.data);
        },
        close: () => reader?.close(),
      };
    } catch (error) {
      reader?.close();
      throw translateSqliteError(error);
    }
  }

  async readRoot(name: string): Promise<Hash | null> {
    this.#assertOpen();
    try {
      const row = this.#selectRoot.get(name);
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
      return hashes.map((hash) => {
        const row = this.#selectBlock.get(hash);
        return row?.data === undefined ? null : asBytes(row.data);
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

      for (const block of publication.blocks) {
        const row = this.#selectBlock.get(block.hash);
        if (row?.data !== undefined) {
          if (!bytesEqual(asBytes(row.data), block.data)) {
            throw new StorageException(
              { tag: "corruption" },
              "hash collision or inconsistent block",
            );
          }
        } else {
          this.#insertBlock.run(block.hash, block.data);
        }
      }

      const nextExists = this.#selectBlock.get(publication.next);
      if (!nextExists) {
        throw new StorageException(
          { tag: "corruption" },
          "published root block is missing",
        );
      }
      this.#setRoot.run(publication.rootName, publication.next);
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
    const format = this.experimentalPayloads
      ? EXPERIMENTAL_FORMAT
      : FORMAT_VERSION;
    const statement = this.#database.prepare(
      "SELECT value FROM storage_metadata WHERE key = 'format-version'",
    );
    const row = statement.get() as { value?: unknown } | undefined;
    if (row?.value === undefined) {
      this.#database
        .prepare(
          "INSERT INTO storage_metadata(key, value) VALUES ('format-version', ?)",
        )
        .run(format);
      return;
    }
    if (!bytesEqual(asBytes(row.value), format)) {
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
    const row = this.#selectRoot.get(name);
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
