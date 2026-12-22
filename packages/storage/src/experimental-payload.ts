import { StorageException } from "./errors.js";
import { hashBlock } from "./hash.js";
import type { Block } from "./persistence.js";
import type { Bytes, Hash, Value } from "./types.js";

const THRESHOLD = 64 * 1024;
// A distinct block type prevents payloads from aliasing revision/tree blocks.
const HEADER = Uint8Array.of(0x4b, 0x42, 0x53, 0x01, 0x04);

export function encodePayload(value: Value): { value: Value; block?: Block } {
  if (value.length < THRESHOLD) {
    const inline = new Uint8Array(1 + value.length);
    inline.set(value, 1);
    return { value: inline };
  }
  const data = new Uint8Array(HEADER.length + value.length);
  data.set(HEADER);
  data.set(value, HEADER.length);
  const hash = hashBlock(data);
  const ref = new Uint8Array(33);
  ref[0] = 1;
  ref.set(hash, 1);
  return { value: ref, block: { hash, data } };
}

export function payloadHash(value: Value): Hash | undefined {
  if (value[0] === 0 && value.length <= THRESHOLD) return undefined;
  if (value[0] === 1 && value.length === 33) return value.subarray(1);
  throw new StorageException(
    { tag: "corruption" },
    "invalid experimental value reference",
  );
}

export function decodePayload(data: Bytes): Value {
  if (
    data.length < HEADER.length + THRESHOLD ||
    !HEADER.every((byte, i) => data[i] === byte)
  ) {
    throw new StorageException(
      { tag: "corruption" },
      "invalid experimental payload block",
    );
  }
  return data.subarray(HEADER.length);
}
