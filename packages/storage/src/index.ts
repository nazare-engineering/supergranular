export interface KeyValueStorage<Value> {
  delete(key: string): boolean;
  entries(): ReadonlyArray<readonly [string, Value]>;
  get(key: string): Value | undefined;
  has(key: string): boolean;
  set(key: string, value: Value): void;
}

export function createMemoryStorage<Value>(
  initialEntries: Iterable<readonly [string, Value]> = [],
): KeyValueStorage<Value> {
  const values = new Map(initialEntries);

  return {
    delete: (key) => values.delete(key),
    entries: () => [...values.entries()],
    get: (key) => values.get(key),
    has: (key) => values.has(key),
    set: (key, value) => {
      values.set(key, value);
    },
  };
}
