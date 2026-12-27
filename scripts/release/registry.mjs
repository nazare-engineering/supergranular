// Post-publication smoke test. Run without any deployment credentials.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const { VERSION: version, INTEGRITY: digest } = process.env;
assert.match(version, /^\d+\.\d+\.\d+-alpha\.\d+$/);
assert.match(digest, /^sha512-[A-Za-z0-9+/]{86}==$/);
const name = "@supergranular/storage";
const npm = (...args) =>
  execFileSync("npm", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const exact = `${name}@${version}`;
const view = (spec, field) =>
  JSON.parse(npm("view", spec, field, "--json", "--prefer-online"));
const temp = mkdtempSync(join(tmpdir(), "published-storage-"));
try {
  for (let attempt = 0; ; attempt++) {
    try {
      assert.equal(view(exact, "dist.integrity"), digest);
      assert.equal(view(name, "dist-tags").alpha, version);
      npm(
        "install",
        "--prefix",
        temp,
        "--no-save",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        exact,
      );
      break;
    } catch (error) {
      if (attempt >= 17) throw error;
      await wait(10000);
    }
  }
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { createMemoryStorage } from "@supergranular/storage";
    const store = createMemoryStorage();
    try { await store.head(); } finally { await store.close(); }
  `,
    ],
    { cwd: temp, stdio: "inherit" },
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
