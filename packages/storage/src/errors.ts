import type { StorageError } from "./types.js";

export class StorageException extends Error {
  readonly storageError: StorageError;

  constructor(storageError: StorageError, message: string = storageError.tag) {
    super(message);
    this.name = "StorageException";
    this.storageError = storageError;
  }
}
