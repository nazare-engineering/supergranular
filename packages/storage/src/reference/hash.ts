import { createHash } from "node:crypto";
import type { Bytes, Hash } from "../types.js";
import { FORMAT_VERSION } from "./format.js";

const DOMAIN = new TextEncoder().encode(
  `supergranular/storage/block/v${FORMAT_VERSION}\0`,
);

export function hashBlock(data: Bytes): Hash {
  const hash = createHash("sha256");
  hash.update(DOMAIN);
  hash.update(data);
  return new Uint8Array(hash.digest());
}
