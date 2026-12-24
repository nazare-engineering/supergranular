import assert from "node:assert/strict";
import test from "node:test";
import { encodeKey, encodeUtf8 } from "../bytes.js";
import { createStorageEngine } from "./engine.js";
import { MemoryPersistence } from "./persistence-memory.js";

test("Prolly tree rebuilds structurally share unchanged content-addressed blocks", async () => {
  const persistence = new MemoryPersistence();
  const storage = await createStorageEngine(persistence, { clock: () => 1n });
  const genesis = await storage.head();
  const initial = await storage.commit({
    expected: genesis,
    mutations: Array.from({ length: 500 }, (_, index) => ({
      key: encodeKey(`key/${index.toString().padStart(4, "0")}`),
      tag: "put" as const,
      value: encodeUtf8(`value/${index}`),
    })),
  });
  assert.equal(initial.tag, "committed");
  if (initial.tag !== "committed") return;

  const afterInitial = (await persistence.listBlocks()).length;
  const updated = await storage.commit({
    expected: initial.revision,
    mutations: [
      {
        key: encodeKey("key/0250"),
        tag: "put",
        value: encodeUtf8("updated"),
      },
    ],
  });
  assert.equal(updated.tag, "committed");
  const afterUpdate = (await persistence.listBlocks()).length;

  assert.ok(afterInitial > 10);
  assert.ok(afterUpdate - afterInitial <= 4);

  const garbage = await storage.collectGarbage({ keepLatest: 1 });
  assert.ok(garbage.deletedBlocks > 0);
  assert.equal(garbage.retainedRevisions, 1);
});
