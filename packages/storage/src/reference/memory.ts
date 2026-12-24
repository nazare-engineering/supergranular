import type {
  Change,
  CommitOutcome,
  CommitRequest,
  GarbageCollectionOptions,
  GarbageCollectionResult,
  KeyRange,
  RevisionId,
  RevisionInfo,
  Snapshot,
  Storage,
} from "../types.js";
import { createStorageEngine } from "./engine.js";
import { MemoryPersistence } from "./persistence-memory.js";

export interface MemoryStorageOptions {
  readonly clock?: () => bigint;
}

export function createMemoryStorage(
  options: MemoryStorageOptions = {},
): Storage {
  return new DeferredStorage(
    createStorageEngine(new MemoryPersistence(), {
      ...(options.clock ? { clock: options.clock } : {}),
    }),
  );
}

class DeferredStorage implements Storage {
  readonly #storage: Promise<Storage>;

  constructor(storage: Promise<Storage>) {
    this.#storage = storage;
  }

  async head(): Promise<RevisionId> {
    return (await this.#storage).head();
  }

  async snapshot(revision?: RevisionId): Promise<Snapshot> {
    return (await this.#storage).snapshot(revision);
  }

  async commit(request: CommitRequest): Promise<CommitOutcome> {
    return (await this.#storage).commit(request);
  }

  async revision(id: RevisionId): Promise<RevisionInfo> {
    return (await this.#storage).revision(id);
  }

  history(from?: RevisionId): AsyncIterable<RevisionInfo> {
    return deferIterable(this.#storage, (storage) => storage.history(from));
  }

  diff(
    from: RevisionId,
    to: RevisionId,
    range?: KeyRange,
  ): AsyncIterable<Change> {
    return deferIterable(this.#storage, (storage) =>
      storage.diff(from, to, range),
    );
  }

  async collectGarbage(
    options?: GarbageCollectionOptions,
  ): Promise<GarbageCollectionResult> {
    return (await this.#storage).collectGarbage(options);
  }

  async close(): Promise<void> {
    return (await this.#storage).close();
  }
}

async function* deferIterable<T>(
  storage: Promise<Storage>,
  operation: (resolved: Storage) => AsyncIterable<T>,
): AsyncIterable<T> {
  yield* operation(await storage);
}
