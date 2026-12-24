import type { Storage } from "../types.js";
import { createStorageEngine } from "./engine.js";

export interface OpenStorageOptions {
  readonly path: string;
  readonly clock?: () => bigint;
}

export async function openStorage(
  options: OpenStorageOptions,
): Promise<Storage> {
  const { SqlitePersistence } = await import("./persistence-sqlite.js");
  const persistence = new SqlitePersistence({ path: options.path });
  try {
    return await createStorageEngine(persistence, {
      ...(options.clock ? { clock: options.clock } : {}),
    });
  } catch (error) {
    await persistence.close();
    throw error;
  }
}
