/** A Durable Object's SQLite, as `createStorage` wants it. `usage` counts the rows Cloudflare bills. */
export function openDatabase(storage) {
  const usage = { rowsRead: 0, rowsWritten: 0 };
  const run = (query, values, read) => {
    const cursor = storage.sql.exec(query, ...values);
    const result = read(cursor);
    usage.rowsRead += cursor.rowsRead;
    usage.rowsWritten += cursor.rowsWritten;
    return result;
  };
  return {
    usage,
    sql: {
      exec: (query) => run(query, [], (cursor) => void cursor.toArray()),
      run(query, a, b) {
        run(query, [a.buffer, b.buffer], (cursor) => cursor.toArray());
        return run("SELECT changes() AS n", [], (cursor) => cursor.one().n);
      },
      get(query, a) {
        const [row] = run(query, [a.buffer], (cursor) => [...cursor.raw()]);
        return row && new Uint8Array(row[0]);
      },
    },
    transaction: (body) => storage.transactionSync(body),
    close() {},
  };
}
