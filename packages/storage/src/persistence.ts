import type { Bytes, Hash } from "./types.js";

export interface Block {
  readonly hash: Hash;
  readonly data: Bytes;
}

export interface Publication {
  readonly rootName: string;
  readonly expected: Hash | null;
  readonly next: Hash;
  readonly blocks: readonly Block[];
}

export interface Persistence {
  readRoot(name: string): Promise<Hash | null>;
  readBlocks(hashes: readonly Hash[]): Promise<readonly (Bytes | null)[]>;
  publish(publication: Publication): Promise<boolean>;
  close(): Promise<void>;
}

export interface RootReference {
  readonly name: string;
  readonly hash: Hash;
}

export interface SnapshotView {
  readonly head: Hash;
  read(hash: Hash): Bytes | undefined;
  close(): void;
}

export interface GarbageCollectingPersistence extends Persistence {
  readonly experimentalPayloads?: boolean;
  openView(): SnapshotView;
  listRoots(): Promise<readonly RootReference[]>;
  listBlocks(): Promise<readonly Hash[]>;
  sweepUnreachable(
    reachable: readonly Hash[],
    expectedRoots: readonly RootReference[],
  ): Promise<number | null>;
}
