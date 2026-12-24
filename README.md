# Supergranular

A framework for building intelligent software.

Supergranular brings versioned state, graphs and computation together, so that AI-native applications need less
code and fewer concepts. It's made of small packages that you can use on their own.

It's at an early stage: storage works and is in alpha, and the rest isn't built yet.

## What's built

[![npm](https://img.shields.io/npm/v/%40supergranular%2Fstorage/alpha)](https://www.npmjs.com/package/@supergranular/storage)

**Storage** is a key-value store that keeps its history. Every commit makes a new revision, and you can read any
old one or see what changed between two. The data lives in SQLite.

| Use it from | Package | Docs |
| --- | --- | --- |
| Node.js and Cloudflare Durable Objects | [`@supergranular/storage` on npm](https://www.npmjs.com/package/@supergranular/storage) | [README](packages/storage/README.md) |
| [Blood](https://blood-lang.org) | `supergranular.storage`, installed from this repo | [README](blood/storage/README.md) |

Both use the same engine, written in Blood. The npm package includes it as WebAssembly, so you don't need Blood.

```sh
npm install @supergranular/storage@alpha
```

```typescript
import { decodeUtf8, encodeKey, encodeUtf8, openStorage } from "@supergranular/storage";

const storage = await openStorage({ path: "./knowledge.sqlite" });

await storage.commit({
  expected: await storage.head(),
  mutations: [{ tag: "put", key: encodeKey("greeting"), value: encodeUtf8("hello") }],
});

const snapshot = await storage.snapshot();
const value = await snapshot.get(encodeKey("greeting"));
console.log(value && decodeUtf8(value)); // hello

snapshot.close();
await storage.close();
```

The API and file format can still change in any release, without a migration. Don't keep your only copy of
important data in it.

## What's not built yet

- **Graph:** graphs on top of storage. `packages/graph` is an empty placeholder.
- **Compute:** computation on top of storage. `packages/compute` is an empty placeholder.

Neither is on npm.

## Development

You need Node 24 or later and pnpm.

```sh
pnpm install
pnpm build
pnpm test
```

You only need Blood to change the engine, and CI can build it for you: see
[Build and test](blood/sqlite-spike/README.md#build-and-test).

## License

Apache-2.0.

Built by [Nazare Engineering](https://nazare.engineering).
