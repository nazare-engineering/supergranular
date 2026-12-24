# Supergranular

A framework for building intelligent software.

Supergranular brings versioned state, graph primitives, and computation together. Its goal is to make sophisticated AI-native applications possible with less code, fewer concepts, and fewer responsibilities for developers.

## Packages

| Package | Description |
| --- | --- |
| `@supergranular/storage` | A versioned key-value store for Node.js and Cloudflare Durable Objects. |
| [`supergranular.storage`](blood/storage/README.md) | Native storage for programs written in Blood. |
| `@supergranular/graph` | Graph primitives. |
| `@supergranular/compute` | Computation primitives. |

## Status

Supergranular is under active development. The storage package is in alpha.

The storage engine is written in Blood and runs as WebAssembly. It implements deterministic Prolly Trees, immutable revisions, snapshots, optimistic commits, scans, history, diffs, stable binary blocks, defensive byte ownership, typed errors, retention, and garbage collection. It supports in-memory, SQLite file, and Durable Object storage.

## Development

This repository is a pnpm workspace.

```bash
pnpm install
pnpm build
```

For watch mode:

```bash
pnpm dev
```

Each TypeScript package exposes its compiled `dist/index.js` entry point and matching declarations. The root TypeScript build generates JavaScript, source maps, declarations, and declaration maps.

Consumers should import from public package interfaces, not package `src/` directories.

## License

Apache-2.0.

Built by [Nazare Engineering](https://nazare.engineering).
