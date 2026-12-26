import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import semver from "semver";
import { name } from "./plan.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.ok(
  ["push", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME),
);
assert.equal(process.env.GITHUB_REF, "refs/heads/main");
assert.equal(process.env.GITHUB_REPOSITORY, "nazare-engineering/supergranular");
const npm = (...args) =>
  execFileSync("npm", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
const { version, previous } = JSON.parse(readFileSync("release/storage.json"));
const tar = "./candidate/storage.tgz";
const digest = `sha512-${createHash("sha512").update(readFileSync(tar)).digest("base64")}`;
assert.equal(digest, readFileSync("candidate/integrity.txt", "utf8"));
assert.match(version, /^\d+\.\d+\.\d+-alpha\.\d+$/);
const exact = `${name}@${version}`;
const view = (spec, field) =>
  JSON.parse(npm("view", spec, field, "--json", "--prefer-online"));
const versions = view(name, "versions");
if (versions.includes(version)) {
  // A rerun after npm accepted the upload must never overwrite a version.
  assert.equal(
    view(exact, "dist.integrity"),
    digest,
    "Published bytes differ from this candidate",
  );
} else {
  assert.equal(
    view(name, "dist-tags").alpha,
    previous,
    "The alpha channel has advanced",
  );
  assert.ok(
    !versions.some(
      (v) => semver.gt(v, version) && semver.prerelease(v)?.[0] === "alpha",
    ),
  );
  const args = [
    "publish",
    tar,
    "--ignore-scripts",
    "--access",
    "public",
    "--tag",
    "alpha",
    "--provenance",
  ];
  npm(...args, "--dry-run");
  npm(...args);
}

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
      if (attempt >= 5) throw error;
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
