import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { engineScenarios } from "../../engine-scenarios.mjs";
import { scenarios } from "../../scenarios.mjs";
import { matchesTypeScript } from "../../storage-scenarios.mjs";
import { treeScenarios } from "../../tree-scenarios.mjs";

describe("Wasm in a Durable Object", () => {
  for (const [name, scenario] of Object.entries({
    ...scenarios,
    ...treeScenarios,
    ...engineScenarios,
  })) {
    test(name, async () => {
      const store = env.SUPERGRANULAR.getByName(name);
      await scenario({
        open: () => store,
        // Drops the object's memory, including the Wasm instance. Only SQLite survives.
        reopen: async () => {
          await evictDurableObject(store);
          return store;
        },
      });
    });
  }

  test("offers the Storage interface inside the object", async () => {
    await runInDurableObject(env.SUPERGRANULAR.getByName("storage"), (object) =>
      matchesTypeScript(object.openStorage()),
    );
  });

  test("keeps its data in the object's own SQLite", async () => {
    const store = env.SUPERGRANULAR.getByName("inspect");
    await store.readRoot("head");
    await runInDurableObject(store, (_, state) => {
      const tables = state.storage.sql
        .exec(
          "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
        )
        .toArray()
        .map(({ name }) => name);
      expect(tables).toEqual(
        expect.arrayContaining(["blocks", "roots", "storage_metadata"]),
      );
    });
  });
});
