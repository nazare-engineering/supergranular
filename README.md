# KBS

Standalone pnpm workspace for KBS packages.

## Packages

- `@kbs/storage` — versioned binary KV semantics and in-memory reference implementation
- `@kbs/graph` — graph primitives
- `@kbs/compute` — computation primitives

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
import {} from "@kbs/storage";
```

Do not import from package `src/` directories.

## Storage status

`@kbs/storage` v0.1 implements immutable revisions, snapshots, optimistic commits, scans, history, diffs, stable binary blocks, deterministic Prolly Trees, in-memory and SQLite persistence, defensive byte ownership, typed errors, retention, and garbage collection.
