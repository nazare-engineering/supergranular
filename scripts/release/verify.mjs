import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { name } from "./plan.mjs";

function npm(cwd, ...args) {
  return execFileSync(
    "npm",
    [...args, "--ignore-scripts", "--no-fund", "--no-audit"],
    { cwd, encoding: "utf8" },
  );
}
const hash = (path) =>
  createHash("sha512").update(readFileSync(path)).digest("base64");
async function install(dir, spec, version) {
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), '{"private":true,"type":"module"}');
  npm(dir, "install", "--no-save", "--package-lock=false", spec);
  const pkg = join(dir, "node_modules", name);
  assert.equal(
    JSON.parse(readFileSync(join(pkg, "package.json"))).version,
    version,
  );
  writeFileSync(join(dir, "consumer.mjs"), `export * from "${name}";`);
  return import(pathToFileURL(join(dir, "consumer.mjs")));
}

async function upgrade(old, next, path) {
  const source = await old.openStorage({ path });
  const key = Uint8Array.of(0, 255);
  const revisions = [];
  try {
    let expected = await source.head();
    revisions.push({ id: expected });
    for (const value of [
      Uint8Array.of(1),
      new Uint8Array(65536).fill(42),
      undefined,
    ]) {
      const result = await source.commit({
        expected,
        mutations: [
          value ? { tag: "put", key, value } : { tag: "delete", key },
        ],
      });
      assert.equal(result.tag, "committed");
      expected = result.revision;
      revisions.push({ id: expected, value });
    }
    for (const revision of revisions)
      revision.root = (await source.revision(revision.id)).root;
  } finally {
    await source.close();
  }
  const store = await next.openStorage({ path });
  try {
    assert.deepEqual(await store.head(), revisions.at(-1).id);
    for (const { id, value, root } of revisions) {
      assert.deepEqual((await store.revision(id)).root, root);
      const snap = await store.snapshot(id);
      try {
        assert.deepEqual(await snap.get(key), value);
      } finally {
        snap.close();
      }
    }
    const result = await store.commit({
      expected: await store.head(),
      mutations: [{ tag: "put", key, value: key }],
    });
    assert.equal(result.tag, "committed");
  } finally {
    await store.close();
  }
}

export async function verify(release, dir, destination) {
  const temp = mkdtempSync(join(tmpdir(), "storage-pack-"));
  try {
    const pkg = join(temp, "package");
    for (const file of ["dist", "src", "wasm", "README.md", "LICENSE"]) {
      cpSync(resolve("packages/storage", file), join(pkg, file), {
        recursive: true,
      });
    }
    for (const file of ["package.json", "CHANGELOG.md"]) {
      cpSync(join(dir, "packages/storage", file), join(pkg, file));
    }
    const [pack] = JSON.parse(
      npm(pkg, "pack", "--json", "--pack-destination", temp),
    );
    assert.equal(pack.name, name);
    assert.equal(pack.version, release.version);
    const files = new Set(pack.files.map((f) => f.path));
    for (const file of [
      "dist/index.js",
      "dist/index.d.ts",
      "dist/cloudflare.js",
      "dist/cloudflare.d.ts",
      "wasm/storage.wasm",
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
    ])
      assert.ok(files.has(file), file);
    for (const file of files)
      assert.doesNotMatch(file, /reference\/|\.test\.|\.env|tsbuildinfo/);
    const tar = join(temp, pack.filename);
    assert.equal(pack.integrity, `sha512-${hash(tar)}`);
    const old = await install(
      join(temp, "old"),
      `${name}@${release.previous}`,
      release.previous,
    );
    const next = await install(join(temp, "next"), tar, release.version);
    assert.equal(
      hash(join(temp, "next", "node_modules", name, "wasm/storage.wasm")),
      hash("packages/storage/wasm/storage.wasm"),
    );
    await upgrade(old, next, join(temp, "upgrade.sqlite"));
    if (destination) {
      mkdirSync(destination, { recursive: true });
      cpSync(tar, join(destination, "storage.tgz"));
      writeFileSync(join(destination, "integrity.txt"), pack.integrity);
    }
    console.log(
      `Verified ${pack.filename} (${files.size} files), clean install and upgrade from ${release.previous}`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
