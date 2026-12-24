import { bytesEqual, bytesToHex, copyBytes } from "../bytes.js";
import { StorageException } from "../errors.js";
import type { Bytes, Hash } from "../types.js";
import type {
  Block,
  GarbageCollectingPersistence,
  Publication,
  RootReference,
} from "./persistence.js";

export class MemoryPersistence implements GarbageCollectingPersistence {
  #blocks = new Map<string, Bytes>();
  readonly #roots = new Map<string, Hash>();
  #closed = false;

  openView() {
    this.#assertOpen();
    const head = this.#roots.get("head");
    if (!head) throw new StorageException({ tag: "corruption" });
    const blocks = this.#blocks;
    return {
      head: copyBytes(head),
      read: (hash: Hash) => {
        const data = blocks.get(bytesToHex(hash));
        return data && copyBytes(data);
      },
      close() {},
    };
  }

  async readRoot(name: string): Promise<Hash | null> {
    this.#assertOpen();
    const root = this.#roots.get(name);
    return root ? copyBytes(root) : null;
  }

  async readBlocks(
    hashes: readonly Hash[],
  ): Promise<readonly (Bytes | null)[]> {
    this.#assertOpen();
    return hashes.map((hash) => {
      const data = this.#blocks.get(bytesToHex(hash));
      return data ? copyBytes(data) : null;
    });
  }

  async publish(publication: Publication): Promise<boolean> {
    this.#assertOpen();
    const current = this.#roots.get(publication.rootName) ?? null;
    if (!sameNullableHash(current, publication.expected)) return false;

    for (const block of publication.blocks) this.#insertBlock(block);
    if (!this.#blocks.has(bytesToHex(publication.next))) {
      throw new StorageException(
        { tag: "corruption" },
        "published root block is missing",
      );
    }
    this.#roots.set(publication.rootName, copyBytes(publication.next));
    return true;
  }

  async listRoots(): Promise<readonly RootReference[]> {
    this.#assertOpen();
    return [...this.#roots.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, hash]) => ({ hash: copyBytes(hash), name }));
  }

  async listBlocks(): Promise<readonly Hash[]> {
    this.#assertOpen();
    return [...this.#blocks.keys()].map(hexToBytes);
  }

  async sweepUnreachable(
    reachable: readonly Hash[],
    expectedRoots: readonly RootReference[],
  ): Promise<number | null> {
    this.#assertOpen();
    if (
      this.#roots.size !== expectedRoots.length ||
      !expectedRoots.every(({ name, hash }) =>
        sameNullableHash(this.#roots.get(name) ?? null, hash),
      )
    )
      return null;
    const retained = new Set(reachable.map(bytesToHex));
    const next = new Map([...this.#blocks].filter(([id]) => retained.has(id)));
    const deleted = this.#blocks.size - next.size;
    this.#blocks = next;
    return deleted;
  }

  async close(): Promise<void> {
    this.#closed = true;
  }

  #insertBlock(block: Block): void {
    const id = bytesToHex(block.hash);
    const existing = this.#blocks.get(id);
    if (existing && !bytesEqual(existing, block.data)) {
      throw new StorageException(
        { tag: "corruption" },
        "hash collision or inconsistent block",
      );
    }
    if (!existing) this.#blocks.set(id, copyBytes(block.data));
  }

  #assertOpen(): void {
    if (this.#closed) throw new StorageException({ tag: "closed" });
  }
}

function sameNullableHash(left: Hash | null, right: Hash | null): boolean {
  if (!left || !right) return left === right;
  return bytesEqual(left, right);
}

function hexToBytes(value: string): Uint8Array {
  const result = new Uint8Array(value.length / 2);
  for (let index = 0; index < result.length; index += 1) {
    result[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return result;
}
