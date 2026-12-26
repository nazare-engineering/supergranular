import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidate } from "./plan.mjs";
import { verify } from "./verify.mjs";

const mode = process.argv[2] ?? "preview";
assert.ok(["preview", "write", "verify"].includes(mode));
const temp = mkdtempSync(join(tmpdir(), "storage-release-"));
try {
  const release = await candidate(mode, temp);
  if (!release) console.log("No pending storage changesets.");
  else {
    const summary = `## Storage ${release.version}\n\n${release.body}\n`;
    console.log(summary);
    if (mode !== "write")
      await verify(
        release,
        mode === "preview" ? temp : ".",
        process.env.RELEASE_ARTIFACT,
      );
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `version=${release.version}\n`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
