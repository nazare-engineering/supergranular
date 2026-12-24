import { listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect, test } from "vitest";

const call = (method, authorization) =>
  exports.default.fetch("https://benchmark.test/", {
    method,
    headers: authorization ? { authorization } : {},
  });

test("refuses calls without the right token", async () => {
  for (const authorization of [
    undefined,
    "Bearer ",
    "Bearer wrong",
    "test-token",
  ])
    expect((await call("POST", authorization)).status).toBe(401);
  expect((await call("GET", "Bearer test-token")).status).toBe(405);
  expect(await listDurableObjectIds(env.BENCHMARK)).toHaveLength(0);
});

test("measures every operation and deletes its data", async () => {
  const response = await call("POST", "Bearer test-token");
  const text = await response.text();
  console.log(text);
  expect(response.status).toBe(200);
  expect(text.match(/^\| [A-Z]/gm)).toHaveLength(15); // With the header.
  const ids = await listDurableObjectIds(env.BENCHMARK);
  for (const id of ids) {
    await runInDurableObject(env.BENCHMARK.get(id), (_, state) => {
      const blocks = state.storage.sql
        .exec("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'blocks'")
        .one().n;
      // Looking at the object starts it again, which makes an empty store.
      if (blocks)
        expect(
          state.storage.sql.exec("SELECT count(*) AS n FROM blocks").one().n,
        ).toBe(2);
    });
  }
});
