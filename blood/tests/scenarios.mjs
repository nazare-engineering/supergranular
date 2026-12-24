// The same checks for every host. `open()` returns a store, and `reopen()` one with fresh memory on
// the same data. Methods may be async.
const DOMAIN = new TextEncoder().encode("supergranular/storage/block/v2\0");

export async function blockHash(data) {
  const input = new Uint8Array(DOMAIN.length + data.length);
  input.set(DOMAIN);
  input.set(data, DOMAIN.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

export function patternBlock(length, seed) {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + seed) & 0xff);
}

const hex = (bytes) =>
  bytes && Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function equal(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${expected}, got ${actual}`);
  }
}

export const scenarios = {
  "saves blocks and keeps them after reopening": async ({ open, reopen }) => {
    const store = await open();
    equal(await store.readRoot("head"), null, "root of a new store");
    const blocks = [patternBlock(5, 1), patternBlock(300, 2)];
    const [first, second] = await Promise.all(blocks.map(blockHash));
    equal(await store.publish("head", null, second, blocks), "ok", "publish");

    const again = await reopen();
    equal(hex(await again.readRoot("head")), hex(second), "root");
    equal(hex(await again.readBlock(first)), hex(blocks[0]), "first block");
    equal(hex(await again.readBlock(second)), hex(blocks[1]), "second block");
    equal(await again.readBlock(new Uint8Array(32)), null, "unknown block");
  },

  "refuses a stale head and saves nothing": async ({ open }) => {
    const store = await open();
    const [a, b, c] = [1, 2, 3].map((seed) => patternBlock(40, seed));
    const [ha, hb, hc] = await Promise.all([a, b, c].map(blockHash));
    equal(await store.publish("head", null, ha, [a]), "ok", "first");
    equal(await store.publish("head", ha, hb, [b]), "ok", "second");
    equal(await store.publish("head", ha, hc, [c]), "conflict", "stale");
    equal(await store.publish("head", null, hc, [c]), "conflict", "not new");
    equal(hex(await store.readRoot("head")), hex(hb), "root");
    equal(await store.readBlock(hc), null, "block of a refused publish");
  },

  "rolls back blocks already written when a publish fails": async ({
    open,
    reopen,
  }) => {
    const store = await open();
    const saved = patternBlock(64, 9);
    const hash = await blockHash(saved);
    const missing = new Uint8Array(32).fill(7);
    equal(
      await store.publish("head", null, missing, [saved]),
      "missing-block",
      "publish",
    );
    equal(await store.readBlock(hash), null, "block before reopening");
    const again = await reopen();
    equal(await again.readBlock(hash), null, "block after reopening");
    equal(await again.readRoot("head"), null, "root");
    equal(await again.publish("head", null, hash, [saved]), "ok", "retry");
  },

  "accepts blocks it already has": async ({ open }) => {
    const store = await open();
    const block = patternBlock(100, 4);
    const hash = await blockHash(block);
    equal(await store.publish("a", null, hash, [block]), "ok", "first");
    equal(await store.publish("b", null, hash, [block, block]), "ok", "again");
    equal(hex(await store.readRoot("a")), hex(hash), "root a");
    equal(hex(await store.readRoot("b")), hex(hash), "root b");
  },

  "stores a 1 MiB block and 500 small ones": async ({ open, reopen }) => {
    const store = await open();
    const large = patternBlock(1024 * 1024, 3);
    const small = Array.from({ length: 500 }, (_, i) =>
      Uint8Array.of(i >> 8, i & 0xff, 1, 2, 3),
    );
    const root = await blockHash(large);
    equal(
      await store.publish("head", null, root, [...small, large]),
      "ok",
      "publish",
    );
    const again = await reopen();
    const read = await again.readBlock(root);
    equal(hex(await blockHash(read)), hex(root), "large block");
    const last = small[499];
    equal(
      hex(await again.readBlock(await blockHash(last))),
      hex(last),
      "small",
    );
  },
};
