import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidate } from "./plan.mjs";

const revision = process.argv[2];
assert.match(revision, /^[0-9a-f]{40}$/);
const parents = execFileSync("git", ["show", "-s", "--format=%P", revision], {
  encoding: "utf8",
}).trim();
assert.match(
  parents,
  /^[0-9a-f]{40}$/,
  "Expected one generated release commit",
);
const dir = mkdtempSync(join(tmpdir(), "release-branch-"));
try {
  await candidate("verify", dir, revision);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
