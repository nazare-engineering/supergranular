// Times Supergranular storage in a real Durable Object. See "Benchmark on Cloudflare" in ../../README.md.
//
// On Cloudflare the clock stands still while code runs, so the object can't time itself. The Worker
// times its calls instead. Those times include the trip to the object and, for writes, the wait until
// Cloudflare has saved them.
import { DurableObject } from "cloudflare:workers";
import { openStorage } from "../../../../packages/storage/dist/cloudflare.js";

const ENTRIES = 10_000;
const encoder = new TextEncoder();
// Even numbers exist after loading, so odd ones are inserts.
const key = (i) => encoder.encode(`item/${String(i).padStart(8, "0")}`);
const value = (seed) =>
  Uint8Array.from({ length: 128 }, (_, i) => (i * 31 + seed * 7) & 0xff);
const put = (i, seed) => ({ tag: "put", key: key(i), value: value(seed) });
const at = (i, step) => ((i * step) % ENTRIES) * 2;

async function count(values) {
  let n = 0;
  for await (const _ of values) n += 1;
  return n;
}

/** Each method returns the rows it used, and what the Worker needs to check the result. */
export class BenchmarkStore extends DurableObject {
  #storage;
  #cursors = []; // Since the last report.

  constructor(ctx, env) {
    super(ctx, env);
    this.#storage = openStorage({
      sql: {
        exec: (...args) => {
          const cursor = ctx.storage.sql.exec(...args);
          this.#cursors.push(cursor);
          return cursor;
        },
      },
      transactionSync: (body) => ctx.storage.transactionSync(body),
    });
  }

  ping() {
    return this.#report();
  }

  load() {
    return this.#commit(
      Array.from({ length: ENTRIES }, (_, i) => put(i * 2, i)),
    );
  }

  replace(i) {
    return this.#commit([put(at(i, 137), i + 1)]);
  }

  append(i) {
    return this.#commit([put(ENTRIES * 2 + i, i)]);
  }

  change100(i) {
    return this.#commit(
      Array.from({ length: 100 }, (_, j) =>
        put(at(i * 100 + j, 7919) + (j % 2), i + j),
      ),
    );
  }

  async get(i, times) {
    const snapshot = await this.#storage.snapshot();
    let found = 0;
    for (let j = 0; j < times; j += 1) {
      if (await snapshot.has(key(at(i * times + j, 3571)))) found += 1;
    }
    snapshot.close();
    return this.#report(found);
  }

  async scan(i, limit) {
    const snapshot = await this.#storage.snapshot();
    const lower = { key: key(at(i, 1201) % ENTRIES), inclusive: true };
    const options = limit ? { limit, range: { lower } } : {};
    const found = await count(snapshot.scan(options));
    snapshot.close();
    return this.#report(found);
  }

  async diffLast() {
    const head = await this.#storage.head();
    const { parent } = await this.#storage.revision(head);
    return this.#report(await count(this.#storage.diff(parent, head)));
  }

  async collectGarbage() {
    const result = await this.#storage.collectGarbage({ keepLatest: 1 });
    return this.#report(result.deletedBlocks);
  }

  /** Drops the object from memory. Always throws in the caller. */
  restart() {
    this.ctx.abort("benchmark restart");
  }

  /** Without this, Cloudflare would keep and bill the object's data. */
  async wipe() {
    await this.ctx.storage.deleteAll();
  }

  async #commit(mutations) {
    const expected = await this.#storage.head();
    const { tag } = await this.#storage.commit({ expected, mutations });
    if (tag !== "committed") throw new Error(tag);
    return this.#report();
  }

  /** The rows used since the last report. */
  #report(found) {
    const cursors = this.#cursors;
    this.#cursors = [];
    const sum = (field) => cursors.reduce((n, cursor) => n + cursor[field], 0);
    return {
      found,
      rowsRead: sum("rowsRead"),
      rowsWritten: sum("rowsWritten"),
      bytes: this.ctx.storage.sql.databaseSize,
    };
  }
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};

async function benchmark(namespace) {
  const id = namespace.newUniqueId();
  const lines = [];
  let bytes = 0;
  const total = { rowsRead: 0, rowsWritten: 0 };

  const measure = async (name, times, call, expected) => {
    const stub = namespace.get(id);
    const samples = [];
    for (let i = 0; i < times; i += 1) {
      const start = performance.now();
      const result = await call(stub, i);
      samples.push({ ms: performance.now() - start, ...result });
      if (expected !== undefined && result.found !== expected)
        throw new Error(`${name}: found ${result.found}, not ${expected}`);
      total.rowsRead += result.rowsRead;
      total.rowsWritten += result.rowsWritten;
      bytes = Math.max(bytes, result.bytes);
    }
    const of = (field) => samples.map((sample) => sample[field]);
    lines.push(
      `| ${name} | ${times} | ${median(of("ms")).toFixed(1)} | ` +
        `${Math.max(...of("ms")).toFixed(1)} | ${median(of("rowsRead"))} | ` +
        `${median(of("rowsWritten"))} |`,
    );
  };

  try {
    await measure("Start a new object", 1, (s) => s.ping());
    await measure("Empty call", 20, (s) => s.ping());
    await measure("Load 10,000 entries", 1, (s) => s.load());
    await measure("Replace 1 value", 30, (s, i) => s.replace(i));
    await measure("Append 1 key", 30, (s, i) => s.append(i));
    await measure("Change 100 keys", 10, (s, i) => s.change100(i));
    await measure("Diff the last commit", 10, (s) => s.diffLast(), 100);
    await measure("Get 1 value", 20, (s, i) => s.get(i, 1), 1);
    await measure("Get 100 values", 20, (s, i) => s.get(i, 100), 100);
    await measure("Scan 100 entries", 20, (s, i) => s.scan(i, 100), 100);
    const entries = ENTRIES + 30 + 500; // Loaded, appended and inserted.
    await measure("Scan everything", 3, (s) => s.scan(0), entries);
    await measure("Collect garbage", 1, (s) => s.collectGarbage());
    await namespace
      .get(id)
      .restart()
      .catch(() => {});
    await measure("Restart with data", 1, (s) => s.ping());
    await measure("Scan after restart", 1, (s) => s.scan(0), entries);
  } finally {
    await namespace.get(id).wipe();
  }
  return [
    "| Operation | Calls | Median ms | Slowest ms | Rows read | Rows written |",
    "|---|---:|---:|---:|---:|---:|",
    ...lines,
    "",
    "Every time includes one call to the object, so compare with the empty call.",
    `This run read ${total.rowsRead} rows and wrote ${total.rowsWritten}, not counting the final wipe.`,
    `Largest database: ${(bytes / 1e6).toFixed(1)} MB.`,
    "",
  ].join("\n");
}

async function allowed(request, token) {
  if (!token) return false; // Refuse everyone if the secret was never set.
  const hash = (text) => crypto.subtle.digest("SHA-256", encoder.encode(text));
  const [given, wanted] = await Promise.all([
    hash(request.headers.get("authorization") ?? ""),
    hash(`Bearer ${token}`),
  ]);
  return crypto.subtle.timingSafeEqual(given, wanted);
}

export default {
  async fetch(request, env) {
    if (!(await allowed(request, env.BENCHMARK_TOKEN)))
      return new Response("Unauthorized\n", { status: 401 });
    if (request.method !== "POST")
      return new Response("Use POST\n", { status: 405 });
    const place = request.cf?.colo ?? "unknown";
    return new Response(
      `Worker location: ${place}\n\n${await benchmark(env.BENCHMARK)}`,
    );
  },
};
