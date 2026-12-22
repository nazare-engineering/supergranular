import type { Bound, Bytes, KeyRange } from "./types.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export function copyBytes(value: Bytes): Bytes {
  return Uint8Array.from(value);
}

export function compareBytes(left: Bytes, right: Bytes): number {
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

export function bytesEqual(left: Bytes, right: Bytes): boolean {
  return (
    left === right ||
    (left.length === right.length && compareBytes(left, right) === 0)
  );
}

export function bytesToHex(value: Bytes): string {
  let result = "";
  for (const byte of value) result += byte.toString(16).padStart(2, "0");
  return result;
}

export function encodeKey(value: string): Bytes {
  return textEncoder.encode(value);
}

export function encodeUtf8(value: string): Bytes {
  return textEncoder.encode(value);
}

export function decodeUtf8(value: Bytes): string {
  return textDecoder.decode(value);
}

export function prefixRange(prefix: Bytes): KeyRange {
  const lower: Bound = { inclusive: true, key: copyBytes(prefix) };
  const upperKey = prefixSuccessor(prefix);
  return upperKey
    ? { lower, upper: { inclusive: false, key: upperKey } }
    : { lower };
}

function prefixSuccessor(prefix: Bytes): Bytes | undefined {
  for (let index = prefix.length - 1; index >= 0; index -= 1) {
    const byte = prefix[index];
    if (byte !== undefined && byte < 0xff) {
      const successor = copyBytes(prefix.subarray(0, index + 1));
      successor[index] = byte + 1;
      return successor;
    }
  }
  return undefined;
}
