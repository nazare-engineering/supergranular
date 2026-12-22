import { createHash } from "node:crypto";
import type { Bytes, Hash } from "./types.js";

const DOMAIN = new TextEncoder().encode("KBS/storage/block/v1\0");

export function hashBlock(data: Bytes): Hash {
  const hash = createHash("sha256");
  hash.update(DOMAIN);
  hash.update(data);
  return new Uint8Array(hash.digest());
}
