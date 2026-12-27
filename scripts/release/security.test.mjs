import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  new URL("../../.github/workflows/publish.yml", import.meta.url),
  "utf8",
);
const job = workflow.split("\n  publish:\n")[1].split("\n  smoke:\n")[0];

test("only the isolated npm job requests OIDC", () => {
  assert.match(job, /environment: npm-alpha/);
  assert.match(job, /id-token: write/);
  assert.doesNotMatch(workflow.replace(job, ""), /id-token: write/);
  assert.doesNotMatch(
    job,
    /actions\/checkout|contents: write|npm install|pnpm/,
  );
});

test("publication checks the artifact and registry before publishing", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "publish-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "candidate"));
  mkdirSync(join(cwd, "package"));
  const VERSION = "1.0.0-alpha.2";
  writeFileSync(
    join(cwd, "package/package.json"),
    JSON.stringify({
      name: "@supergranular/storage",
      version: VERSION,
      publishConfig: { access: "public", tag: "alpha" },
    }),
  );
  execFileSync(
    "tar",
    ["-czf", "candidate/storage.tgz", "package/package.json"],
    { cwd },
  );
  const INTEGRITY =
    "sha512-" +
    createHash("sha512")
      .update(readFileSync(join(cwd, "candidate/storage.tgz")))
      .digest("base64");
  const script = job.split("run: |\n")[1];
  const run = (options = {}) =>
    spawnSync(
      "bash",
      [
        "-c",
        `
npm() {
 case "$1:$3" in
 view:versions) echo "$VERSIONS";;
 view:dist-tags.alpha) echo 1.0.0-alpha.1;;
 view:dist.integrity) echo "$REMOTE";;
 publish:*) echo "mock $*";;
 *) exit 2;;
 esac
}
readonly -f npm
${script}`,
      ],
      {
        cwd,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          VERSION,
          INTEGRITY,
          PREVIOUS: "1.0.0-alpha.1",
          VERSIONS: '["1.0.0-alpha.1"]',
          ...options,
        },
      },
    );
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  const calls = good.stdout
    .split("\n")
    .filter((line) => line.startsWith("mock "));
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1] + " --dry-run");
  assert.match(calls[1], /--ignore-scripts .*--tag alpha --provenance$/);
  const existing = { VERSIONS: JSON.stringify([VERSION]) };
  const retry = run({ ...existing, REMOTE: INTEGRITY });
  assert.equal(retry.status, 0);
  assert.doesNotMatch(retry.stdout, /mock /);
  for (const bad of [
    { INTEGRITY: "wrong" },
    { VERSION: "1.0.0-alpha.3" },
    { PREVIOUS: "stale" },
    existing,
    { VERSIONS: '["1.0.0-alpha.3"]' },
  ]) {
    const result = run(bad);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /mock /);
  }
});
