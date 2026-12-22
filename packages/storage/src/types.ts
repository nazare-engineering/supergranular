export type Bytes = Uint8Array;
export type Key = Bytes;
export type Value = Bytes;
export type Hash = Bytes;
export type RevisionId = Bytes;

export interface Entry {
  readonly key: Key;
  readonly value: Value;
}

export type Mutation =
  | { readonly tag: "put"; readonly key: Key; readonly value: Value }
  | { readonly tag: "delete"; readonly key: Key };

export interface Bound {
  readonly key: Key;
  readonly inclusive: boolean;
}

export interface KeyRange {
  readonly lower?: Bound;
  readonly upper?: Bound;
}

export interface ScanOptions {
  readonly range?: KeyRange;
  readonly reverse?: boolean;
  readonly limit?: number;
}

export type StorageError =
  | { readonly tag: "revision-not-found" }
  | { readonly tag: "invalid-range" }
  | { readonly tag: "invalid-input" }
  | { readonly tag: "closed" }
  | { readonly tag: "corruption" }
  | { readonly tag: "unsupported-format" }
  | { readonly tag: "io"; readonly message: string };

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export interface RevisionInfo {
  readonly id: RevisionId;
  readonly parent: RevisionId | null;
  readonly root: Hash;
  readonly timestamp: bigint;
  readonly metadata?: Bytes;
}

export interface Snapshot {
  close(): void;
  readonly revision: RevisionId;
  get(key: Key): Promise<Value | undefined>;
  has(key: Key): Promise<boolean>;
  scan(options?: ScanOptions): AsyncIterable<Entry>;
}

export interface CommitRequest {
  readonly expected: RevisionId;
  readonly mutations: readonly Mutation[];
  readonly metadata?: Bytes;
}

export type CommitOutcome =
  | { readonly tag: "committed"; readonly revision: RevisionId }
  | { readonly tag: "conflict"; readonly head: RevisionId };

export type Change =
  | { readonly tag: "added"; readonly key: Key; readonly after: Value }
  | {
      readonly tag: "modified";
      readonly key: Key;
      readonly before: Value;
      readonly after: Value;
    }
  | { readonly tag: "deleted"; readonly key: Key; readonly before: Value };

export interface GarbageCollectionOptions {
  readonly keepLatest?: number;
  readonly retain?: readonly RevisionId[];
}

export interface GarbageCollectionResult {
  readonly deletedBlocks: number;
  readonly retainedBlocks: number;
  readonly retainedRevisions: number;
  readonly scannedBlocks: number;
}

export interface Storage {
  head(): Promise<RevisionId>;
  snapshot(revision?: RevisionId): Promise<Snapshot>;
  commit(request: CommitRequest): Promise<CommitOutcome>;
  revision(id: RevisionId): Promise<RevisionInfo>;
  history(from?: RevisionId): AsyncIterable<RevisionInfo>;
  diff(
    from: RevisionId,
    to: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change>;
  collectGarbage(
    options?: GarbageCollectionOptions,
  ): Promise<GarbageCollectionResult>;
  close(): Promise<void>;
}
