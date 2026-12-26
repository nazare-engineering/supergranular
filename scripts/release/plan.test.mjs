import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { candidate, json, manifest, name, plan } from "./plan.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "alpha-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file, content) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  };
  put(
    manifest,
    json({ name, version: "0.1.0-alpha.2", publishConfig: { tag: "alpha" } }),
  );
  put("blood/storage/package.blood", 'version: "0.1.0-alpha.3"');
  put("blood/storage/README.md", '@v0.1.0-alpha.3 tag: "v0.1.0-alpha.3"');
  put("packages/storage/CHANGELOG.md", "# Changelog\n\n## 0.1.0-alpha.2\n");
  put(".changeset/config.json", "{}");
  const note = () =>
    put(
      ".changeset/fix.md",
      '---\n"@supergranular/storage": patch\n---\n\nFix storage.',
    );
  return { dir, put, note };
}

test("empty changesets skip publication and accidental version drift fails closed", async (t) => {
  const { dir, put, note } = fixture(t);
  assert.equal(await plan(dir, "base"), undefined);
  note();
  put("blood/storage/package.blood", 'version: "0.1.0-alpha.9"');
  await assert.rejects(plan(dir, "base"), /drift/);
  put("blood/storage/package.blood", 'version: "0.1.0"');
  await assert.rejects(plan(dir, "base"), /numbered alpha/);
});

test("prepare and verify a release, reject unrelated edits and advance the next alpha", async (t) => {
  const { dir, note, put } = fixture(t);
  note();
  const original = process.cwd();
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "fixture");
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Fixture");
  commit();
  const base = git("rev-parse", "HEAD");
  const scratch = mkdtempSync(join(tmpdir(), "alpha-plan-"));
  try {
    process.chdir(dir);
    const release = await candidate("write", scratch);
    assert.equal(release.version, "0.1.0-alpha.4");
    assert.equal(release.base, base);
    assert.match(
      readFileSync("blood/storage/README.md", "utf8"),
      /@v0.1.0-alpha.4/,
    );
    assert.match(
      readFileSync("packages/storage/CHANGELOG.md", "utf8"),
      /Fix storage/,
    );
    commit();
    rmSync(scratch, { recursive: true });
    assert.deepEqual(await candidate("verify", scratch), release);
    assert.equal(await plan(dir, "next"), undefined);
    note();
    assert.equal((await plan(dir, "next")).release.version, "0.1.0-alpha.5");
    rmSync(".changeset/fix.md");
    put("unexpected.txt", "not part of the release");
    git("add", ".");
    git("commit", "--amend", "--no-edit", "-q");
    await assert.rejects(candidate("verify", scratch), /unexpected.txt/);
  } finally {
    process.chdir(original);
    rmSync(scratch, { recursive: true, force: true });
  }
});
