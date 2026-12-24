// Storage in a Cloudflare Durable Object, on the object's own SQLite.
import module from "../wasm/storage.wasm";
import {
  type DurableObjectSqlite,
  openDatabase,
} from "./cloudflare-database.js";
import { createStorage, type StorageOptions } from "./storage.js";
import type { Storage } from "./types.js";

export * from "./bytes.js";
export type {
  DurableObjectSqlite,
  SqliteCursor,
} from "./cloudflare-database.js";
export * from "./errors.js";
export type { StorageOptions } from "./storage.js";
export * from "./types.js";

/**
 * Opens the store in `ctx.storage`, and creates it if it's new. Call it once per object, such as in the
 * constructor: garbage collection only knows about snapshots of the storage it's called on.
 */
export function openStorage(
  storage: DurableObjectSqlite,
  options?: StorageOptions,
): Storage {
  return createStorage(module, openDatabase(storage), options);
}
