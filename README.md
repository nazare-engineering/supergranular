# Supergranular

Standalone pnpm workspace for Supergranular packages.

## Packages

- `@supergranular/storage` — versioned key-value storage on SQLite, for Node and Cloudflare Durable Objects
- [`supergranular.storage`](blood/storage/README.md) — the same storage for programs written in Blood
- `@supergranular/graph` — graph primitives
- `@supergranular/compute` — computation primitives

Each package exposes only its compiled `dist/index.js` entry point and matching TypeScript declarations.

## Setup

```bash
pnpm install
pnpm build
```

## Development

```bash
pnpm dev
```

The root TypeScript build watches all package projects and writes JavaScript, source maps, declarations, and declaration maps into each package's `dist/` directory.

Consumers import public package interfaces:

```typescript
import {} from "@supergranular/storage";
```

Do not import from package `src/` directories.

## Storage status

`@supergranular/storage` is in alpha. Its engine is written in Blood and runs as WebAssembly. It implements immutable revisions, snapshots, optimistic commits, scans, history, diffs, stable binary blocks, deterministic Prolly Trees, in-memory, SQLite file and Durable Object storage, defensive byte ownership, typed errors, retention, and garbage collection.
