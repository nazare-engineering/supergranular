import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

// Replay exact Supergranular block traffic, not 7,809 direct SQL key/value inserts.
export function replayRawSqlite(path, trace) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE blocks (hash BLOB PRIMARY KEY NOT NULL, data BLOB NOT NULL) WITHOUT ROWID;
      CREATE TABLE roots (name TEXT PRIMARY KEY NOT NULL, hash BLOB NOT NULL REFERENCES blocks(hash)) WITHOUT ROWID;
      CREATE TABLE storage_metadata (key TEXT PRIMARY KEY NOT NULL, value BLOB NOT NULL) WITHOUT ROWID;
      INSERT INTO storage_metadata VALUES ('format-version', x'02');
    `);
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.equal(db.prepare("PRAGMA synchronous").get().synchronous, 2);
    const root = db.prepare("SELECT hash FROM roots WHERE name = ?");
    const select = db.prepare("SELECT data FROM blocks WHERE hash = ?");
    const insert = db.prepare(
      "INSERT INTO blocks(hash, data) VALUES (?, ?) ON CONFLICT(hash) DO NOTHING",
    );
    const setRoot = db.prepare(
      "INSERT INTO roots(name, hash) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET hash = excluded.hash",
    );
    return trace.map(({ reads, publication: p }) => {
      let start = performance.now();
      if (reads.length) {
        const reader = new DatabaseSync(path, { readOnly: true });
        try {
          reader.exec("BEGIN");
          assert.deepEqual(
            reader.prepare("SELECT hash FROM roots WHERE name = 'head'").get()
              ?.hash,
            p.expected,
          );
          const read = reader.prepare("SELECT data FROM blocks WHERE hash = ?");
          for (const hash of reads) assert.ok(read.get(hash));
        } finally {
          reader.close();
        }
      }
      const rawReadMs = performance.now() - start;
      start = performance.now();
      db.exec("BEGIN IMMEDIATE");
      assert.deepEqual(root.get(p.rootName)?.hash ?? null, p.expected);
      for (const { hash, data } of p.blocks) {
        if (insert.run(hash, data).changes === 0) {
          assert.deepEqual(select.get(hash)?.data, data);
        }
      }
      assert.ok(select.get(p.next));
      setRoot.run(p.rootName, p.next);
      const rawWriteMs = performance.now() - start;
      start = performance.now();
      db.exec("COMMIT");
      const rawCommitMs = performance.now() - start;
      return {
        rawReadMs,
        rawWriteMs,
        rawCommitMs,
        rawPublishMs: rawWriteMs + rawCommitMs,
        rawTotalMs: rawReadMs + rawWriteMs + rawCommitMs,
      };
    });
  } finally {
    db.close();
  }
}
