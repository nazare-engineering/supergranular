import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { dirname, join } from "node:path";
import { readChangesets } from "@changesets/read";
import semver from "semver";

export const name = "@supergranular/storage";
export const manifest = "packages/storage/package.json";
const blood = "blood/storage/package.blood";
const docs = "blood/storage/README.md";
const changelog = "packages/storage/CHANGELOG.md";
const record = "release/storage.json";
const read = (dir, file) => readFileSync(join(dir, file), "utf8");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
export const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

export async function plan(dir, base) {
  const notes = (await readChangesets(dir)).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const changes = notes.filter((n) => n.releases.length);
  if (!changes.length) return;
  const pkg = JSON.parse(read(dir, manifest));
  assert.equal(pkg.name, name);
  assert.equal(pkg.publishConfig.tag, "alpha");
  const native = read(dir, blood);
  const previous = pkg.version;
  const nativeVersion = native.match(/version: "([^"]+)"/)?.[1];
  for (const v of [previous, nativeVersion]) {
    assert.ok(
      semver.valid(v) && /^\d+\.\d+\.\d+-alpha\.\d+$/.test(v),
      "Expected numbered alpha versions",
    );
  }
  assert.ok(
    previous === nativeVersion ||
      (previous === "0.1.0-alpha.2" && nativeVersion === "0.1.0-alpha.3"),
    "Unexpected version drift",
  );
  const version = semver.inc(
    semver.gt(nativeVersion, previous) ? nativeVersion : previous,
    "prerelease",
    "alpha",
  );
  const sections = { major: [], minor: [], patch: [] };
  for (const change of changes) {
    const [r] = change.releases;
    assert.ok(
      change.releases.length === 1 &&
        r.name === name &&
        Object.hasOwn(sections, r.type) &&
        change.summary.trim(),
      `Invalid storage changeset ${change.id}`,
    );
    sections[r.type].push(`- ${change.summary.trim()}`);
  }
  const body = Object.entries(sections)
    .filter(([, items]) => items.length)
    .map(
      ([kind, items]) =>
        `### ${{ major: "Breaking changes", minor: "Improvements", patch: "Fixes" }[kind]}\n\n${items.join("\n")}`,
    )
    .join("\n\n");
  const log = read(dir, changelog);
  assert.ok(
    log.startsWith(`# Changelog\n\n## ${previous}\n`),
    "Use changesets for unreleased entries",
  );
  const release = { version, previous, base, body };
  assert.ok(
    read(dir, docs).includes(`@v${nativeVersion}`) &&
      read(dir, docs).includes(`tag: "v${nativeVersion}"`),
    "Blood installation instructions are out of date",
  );
  const updates = new Map([
    [manifest, json({ ...pkg, version })],
    [
      blood,
      native.replace(`version: "${nativeVersion}"`, `version: "${version}"`),
    ],
    [
      docs,
      read(dir, docs)
        .replaceAll(`@v${nativeVersion}`, `@v${version}`)
        .replaceAll(`tag: "v${nativeVersion}"`, `tag: "v${version}"`),
    ],
    [
      changelog,
      `# Changelog\n\n## ${version}\n\n${body}\n\n${log.slice("# Changelog\n\n".length)}`,
    ],
    [record, json(release)],
  ]);
  for (const note of notes) {
    assert.match(note.id, /^[a-zA-Z0-9_-]+$/);
    updates.set(`.changeset/${note.id}.md`, null);
  }
  return { release, updates };
}

export async function candidate(mode, dir, revision = "HEAD") {
  const verify = mode === "verify";
  const base = git("rev-parse", verify ? `${revision}^1` : "HEAD");
  if (verify) {
    // Recreate the reviewed plan from the actual first parent. Reject stale
    // release branches and any additional edits in the release commit.
    const files = git(
      "ls-tree",
      "-r",
      "--name-only",
      base,
      ".changeset",
      manifest,
      blood,
      docs,
      changelog,
    ).split("\n");
    for (const file of files) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(
        join(dir, file),
        execFileSync("git", ["show", `${base}:${file}`]),
      );
    }
  } else {
    for (const file of [".changeset", manifest, blood, docs, changelog]) {
      cpSync(file, join(dir, file), { recursive: true });
    }
  }
  const result = await plan(dir, base);
  if (!result) {
    assert.ok(!verify, "Missing release changesets");
    return;
  }
  const { release, updates } = result;
  if (verify) {
    assert.deepEqual(
      git("diff", "--name-only", base, revision).split("\n").sort(),
      [...updates.keys()].sort(),
    );
    for (const [file, data] of updates) {
      const entry = git("ls-tree", revision, "--", file);
      if (data === null) assert.equal(entry, "", file);
      else {
        assert.match(entry, /^100644 blob /, file);
        assert.equal(
          execFileSync("git", ["show", `${revision}:${file}`], {
            encoding: "utf8",
          }),
          data,
          file,
        );
        if (revision === "HEAD") assert.equal(read(".", file), data, file);
      }
    }
  } else {
    for (const [file, data] of updates) {
      const target = join(mode === "write" ? "." : dir, file);
      if (data === null) rmSync(target);
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
      }
    }
  }
  return release;
}
