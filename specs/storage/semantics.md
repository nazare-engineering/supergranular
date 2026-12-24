# Supergranular/storage — Technical Specification

**Version:** 0.1.0-draft  
**Status:** Architectural specification  
**Implementation:** TypeScript → Blood  
**Persistence:** SQLite  
**Storage engine:** Prolly Trees

## 1. Purpose

Supergranular/storage is an embedded, versioned key-value storage engine designed as the foundational persistence layer for intelligent software.

It provides a minimal set of composable storage primitives upon which developers can build knowledge graphs, annotation systems, incremental computation, agent memory, provenance tracking and other stateful intelligent systems.

Supergranular/storage owns the semantics of versioned knowledge state while delegating physical persistence to SQLite. Its purpose is not to replace general-purpose databases, but to eliminate the storage-related complexity that developers otherwise need to manage when building sophisticated intelligent applications.

## 2. Design objectives

- Minimal public interface.
- Deterministic storage semantics.
- Immutable historical revisions and consistent snapshots.
- Efficient structural sharing and comparison of historical states.
- Atomic state transitions.
- Language-independent specification.
- Embedded operation and low operational complexity.
- Composability with higher-level abstractions.

The primary measure of success is whether applications built on Supergranular require substantially less code, fewer concepts and fewer developer responsibilities.

## 3. Architecture

```text
Applications / Agents
         │
         ▼
Supergranular/graph · Supergranular/compute
         │
         ▼
     Supergranular/storage
         │
         ▼
   Prolly Tree Engine
         │
         ▼
       SQLite
```

| Layer | Responsibility |
|---|---|
| Applications | Domain semantics and behavior |
| Supergranular/graph | Relationships, traversal and graph indexes |
| Supergranular/compute | Dependencies, invalidation and computation |
| Supergranular/storage | Versioned KV semantics |
| Prolly Tree engine | Ordered trees, chunking, structural sharing and diffs |
| SQLite | Physical persistence, transactions and crash recovery |

Storage must not depend on graph, compute or application-level abstractions.

## 4. Logical data model

```text
State = OrderedMap<Bytes, Bytes>
Revision = Identity + Parent + StateRoot + Metadata
Commit(State, Mutations) → NewState
```

Every committed state is identified by an immutable revision. Unchanged portions of the state are structurally shared between revisions. The storage engine has no knowledge of the meaning of keys or values.

## 5. Core types

```typescript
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
```

### 5.1 Key semantics

Keys are arbitrary byte sequences, ordered lexicographically by unsigned byte values. When one key is a prefix of another, the shorter key sorts first. Ordering must not depend on locale, Unicode collation or implementation language. String and composite keys are provided through SDK-level encoding utilities.

### 5.2 Value semantics

Values are opaque byte sequences. Storage does not perform serialization, schema validation or interpretation. Empty values are valid and distinct from absent values.

### 5.3 Memory ownership

Public operations must not allow callers to mutate committed state through shared byte buffers. The TypeScript implementation must defensively copy buffers at ownership boundaries or guarantee equivalent isolation. Correctness must not rely on garbage collection.

## 6. Range queries

```typescript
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
function prefixRange(prefix: Key): KeyRange;
```

Range scans operate against a specific snapshot and return entries in deterministic key order. Prefix scans are expressed as ranges through the SDK utility, which must handle empty prefixes and prefixes with no finite upper bound.

## 7. Error model

```typescript
export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type StorageError =
  | { readonly tag: "revision-not-found" }
  | { readonly tag: "invalid-range" }
  | { readonly tag: "invalid-input" }
  | { readonly tag: "closed" }
  | { readonly tag: "corruption" }
  | { readonly tag: "unsupported-format" }
  | { readonly tag: "io"; readonly message: string };
```

Expected failures are explicit in the portable core. The TypeScript SDK may translate errors into typed exceptions.

## 8. Revisions

```typescript
export interface RevisionInfo {
  readonly id: RevisionId;
  readonly parent: RevisionId | null;
  readonly root: Hash;
  readonly timestamp: bigint;
  readonly metadata?: Bytes;
}
```

Revisions are immutable, reference valid tree roots, and reference their parent except at genesis. Historical revisions remain readable while retained. Revision identity is independent of runtime object identity. Revision records use canonical binary encoding. Initial history is linear; branching and merging are out of scope.

Every newly initialized store contains a valid genesis revision representing an empty state, with no parent. The store always has a valid head after successful initialization.

## 9. Snapshots

```typescript
export interface Snapshot {
  readonly revision: RevisionId;
  get(key: Key): Promise<Value | undefined>;
  has(key: Key): Promise<boolean>;
  scan(options?: ScanOptions): AsyncIterable<Entry>;
}
```

A snapshot represents an immutable view of a committed revision. Subsequent commits must not change its observable contents. Reads must not observe partially committed state. Historical and current snapshots have identical read semantics. A future native implementation may use explicit revision identifiers or resource handles internally.

## 10. Commits

```typescript
export interface CommitRequest {
  readonly expected: RevisionId;
  readonly mutations: readonly Mutation[];
  readonly metadata?: Bytes;
}
export type CommitOutcome =
  | { readonly tag: "committed"; readonly revision: RevisionId }
  | { readonly tag: "conflict"; readonly head: RevisionId };
```

- Mutations are applied in supplied order; later mutations to the same key supersede earlier ones.
- Deleting an absent key is valid; putting a value replaces the previous value.
- All mutations become visible atomically.
- A commit succeeds only if the current head equals the expected revision.
- A conflicting commit does not modify visible state.
- For v0.1, a successful commit creates a new revision even when the resulting tree root is unchanged, preserving commit history and metadata independently of logical changes.

The initial implementation uses whole-store optimistic concurrency control. Conflict resolution and retry policy belong to the consumer. The engine must not silently rebase mutations.

## 11. Revision differences

```typescript
export type Change =
  | { readonly tag: "added"; readonly key: Key; readonly after: Value }
  | { readonly tag: "modified"; readonly key: Key; readonly before: Value; readonly after: Value }
  | { readonly tag: "deleted"; readonly key: Key; readonly before: Value };
```

A diff describes net logical differences between two committed states, independent of intermediate commits. Unchanged keys must not appear. Changes are returned in ascending key order. Where possible, shared tree hashes should allow unchanged subtrees to be skipped.

## 12. Public storage interface

```typescript
export interface Storage {
  head(): Promise<RevisionId>;
  snapshot(revision?: RevisionId): Promise<Snapshot>;
  commit(request: CommitRequest): Promise<CommitOutcome>;
  revision(id: RevisionId): Promise<RevisionInfo>;
  history(from?: RevisionId): AsyncIterable<RevisionInfo>;
  diff(from: RevisionId, to: RevisionId, range?: KeyRange): AsyncIterable<Change>;
  close(): Promise<void>;
}
```

`head()` returns the current committed revision. `snapshot()` captures the current head or opens a specified historical revision. `commit()` atomically publishes a revision or reports a conflict. `revision()` retrieves immutable metadata. `history()` traverses ancestry from the specified revision or head toward genesis. `diff()` compares two retained states. `close()` releases owned resources. Expected operational errors other than conflicts are exposed through typed SDK errors, with explicit results in the portable core.

## 13. Prolly Tree engine

Content-addressed Prolly Trees combine ordered tree structures, content-defined chunking and immutable nodes, providing ordered access, scans, structural sharing, immutable historical states and efficient comparison.

- Nodes are immutable and addressed by hashes of canonical binary representations.
- Leaves contain ordered key-value entries; internal nodes contain child references and routing information.
- Unchanged nodes are reused across revisions.
- Tree construction is deterministic for a given logical state and format version.
- Tree roots identify logical states under the specified encoding and chunking algorithm.

```text
get(root, key)
scan(root, range)
apply(root, mutations)
diff(rootA, rootB)
validate(root)
```

Algorithms must operate independently of SQLite query semantics. Node layout, chunking, node size limits and hashing must be specified separately before durable format compatibility is promised.

## 14. SQLite persistence

SQLite is the canonical physical persistence layer. Supergranular does not maintain a generic multi-database abstraction or multiple SQL dialects. SQLite provides durable block persistence, atomic transactions, physical storage management, crash recovery, concurrent reader coordination and serialized writes. Supergranular owns logical trees, revisions and state transitions.

### 14.1 Initial database schema

```sql
CREATE TABLE blocks (
    hash BLOB PRIMARY KEY NOT NULL,
    data BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE roots (
    name TEXT PRIMARY KEY NOT NULL,
    hash BLOB NOT NULL,
    FOREIGN KEY (hash) REFERENCES blocks(hash)
) WITHOUT ROWID;

CREATE TABLE storage_metadata (
    key TEXT PRIMARY KEY NOT NULL,
    value BLOB NOT NULL
) WITHOUT ROWID;
```

### 14.2 Blocks

Blocks contain immutable content-addressed tree leaves, internal nodes and revision records. Insertion is idempotent. Existing blocks must never be overwritten with different content. Hash collisions or inconsistent representations are corruption.

### 14.3 Roots

Roots are mutable references to committed revision records. Initially there is a single named head per logical store. Named roots permit future internal extensions without implying public branching support.

### 14.4 Storage metadata

Records physical and logical format information, including format version. Unsupported formats must fail explicitly.

### 14.5 Atomic publication

1. Read expected revision.
2. Construct candidate tree and revision.
3. Begin SQLite write transaction.
4. Verify current head.
5. Insert required immutable blocks.
6. Update head reference.
7. Commit SQLite transaction.

On failure, roll back. A successful commit must not expose a head referencing missing blocks. Construct trees outside the write transaction where practical to minimize lock duration.

### 14.6 Durability

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
```

These initial embedded SQLite settings are subject to runtime support and must be verified. Persistent backends must document their environment's durability guarantees. Supergranular must not implement its own WAL or disk-page management.

## 15. Internal persistence boundary

Separate tree algorithms from I/O for testing, portability and migration to Blood, not to create a public database adapter ecosystem.

```typescript
export interface Block {
  readonly hash: Hash;
  readonly data: Bytes;
}
export interface Publication {
  readonly rootName: string;
  readonly expected: Hash | null;
  readonly next: Hash;
  readonly blocks: readonly Block[];
}
export interface Persistence {
  readRoot(name: string): Promise<Hash | null>;
  readBlocks(hashes: readonly Hash[]): Promise<readonly (Bytes | null)[]>;
  publish(publication: Publication): Promise<boolean>;
  close(): Promise<void>;
}
```

`publish()` atomically persists required blocks and updates the root, or leaves committed state unchanged. Initial implementations are SQLite and in-memory persistence for deterministic testing. Memory is not a production durability backend.

## 16. Portable core

Use plain data structures, explicit state transitions, discriminated unions, binary representations, explicit resource ownership and dependencies, deterministic algorithms and canonical serialization.

External effects include persistence, clock access, resource management and runtime-specific execution. Cryptographic hashing is a deterministic primitive with a specified algorithm and replaceable implementation.

Do not depend on JavaScript object identity, property ordering, locale-dependent comparison, implicit serialization, runtime-specific asynchronous iteration or global mutable services.

## 17. TypeScript SDK

The SDK provides ergonomic string and composite key encoding, typed codecs, async iterators, snapshot objects, typed errors and convenience operations.

```typescript
const storage = await openStorage({ path: "./knowledge.sqlite" });
const snapshot = await storage.snapshot();
const result = await storage.commit({
  expected: snapshot.revision,
  mutations: [{
    tag: "put",
    key: encodeKey("message/m001"),
    value: encodeJSON({ text: "Example message" })
  }]
});
```

The SDK should remain stable when moving to Blood. Public interfaces must not expose SQLite connections, SQL or internal tree nodes.

## 18. Higher-level composition

### Graphs

```text
node/m001
node/a001
edge/m001/annotated-by/a001
reverse/a001/annotated-by/m001
```

Primary records and relationship indexes can be updated in one commit, inheriting versioning and snapshot consistency. Traversal and relationship semantics remain outside storage.

### Annotations

Independent records reference source records or other annotations. Storage does not interpret annotation types, provenance, spans or linguistic semantics.

### Computation

Supergranular/compute uses revisions and diffs to identify changed inputs, invalidate derived state and reproduce computations. Dependency tracking and scheduling remain outside storage.

## 19. Repository organization

```text
supergranular/
├── specs/storage/
│   ├── semantics.md
│   ├── invariants.md
│   ├── binary-format.md
│   └── algorithms.md
├── conformance/storage/
├── packages/
│   ├── storage/
│   ├── storage-core/
│   ├── storage-prolly/
│   ├── persistence-sqlite/
│   ├── persistence-memory/
│   └── storage-testing/
├── benchmarks/
│   ├── storage/
│   └── workloads/
└── pnpm-workspace.yaml
```

These are logical boundaries, not mandatory independent packages. Supergranular and agents remain standalone Git repositories; agents consume public interfaces.

## 20. Development workflow

Develop Supergranular and consuming applications in parallel. Use one canonical Supergranular checkout with continuously compiled outputs and locally linked packages, without npm publishing. CI and production must use reproducible Supergranular revisions rather than machine-specific links.

## 21. Testing strategy

### Conformance

Language-independent tests cover initialization, key ordering, reads/writes, empty keys/values, deletion, range/prefix scans, atomic commits, concurrent conflicts, historical snapshots, history, diffs, buffer ownership, resource lifecycle and error semantics.

### Property-based testing

Execute randomized operation sequences against a simple ordered-map reference model, the Prolly Tree engine with memory persistence, and the engine with SQLite persistence. Observable logical states must be equivalent.

### Persistence testing

Verify reopening, durability of acknowledged commits, rollback, interrupted writes, concurrent access, missing/corrupted blocks and unsupported formats. Crash recovery tests should include actual process interruption, not only simulated exceptions.

### Portable test vectors

Fixtures must be independent of TypeScript and its testing framework, use documented binary encoding, and be executable by Blood. Binary-format fixtures verify canonical encodings, hashes and tree construction.

## 22. Application-driven validation

| Agent | Workloads |
|---|---|
| GhostWriter | Corpus ingestion, annotation storage, overlapping annotations, relationship indexes, historical author models, comparison of analytical results |
| Reply Guy | Incremental ingestion, derived records, frequent updates, historical inspection, changes between computation inputs |
| Strategic Intelligence | Evidence accumulation, evolving claims, entity relationships, historical assessments, provenance and revision consistency |

Application semantics must not leak into storage.

## 23. Performance evaluation

Measure point-read latency, range-scan throughput, commit latency, diff latency, database growth, block reuse, read/write amplification, memory consumption and concurrent conflict rate. Include realistic workloads. Guarantees must be measured, not assumed. Also measure application code and infrastructure responsibilities eliminated by Supergranular.

## 24. Future Blood implementation

The TypeScript implementation is the initial executable reference. Blood should preserve logical semantics, SDK behavior, canonical binary formats, tree algorithms, conformance fixtures, SQLite persistence and revision compatibility.

Migration: TypeScript reference → portable specification → Blood implementation → differential testing → native/WASM integration → production replacement.

Agents must not need to redesign their storage models. Blood interoperability, effect handling and memory management remain deferred until tooling matures.

## 25. Deployment

| Environment | Persistence arrangement |
|---|---|
| Tests | In-memory persistence |
| Local development | Embedded SQLite |
| Desktop | Embedded SQLite |
| Native binary | Embedded SQLite |
| Persistent server | Embedded SQLite |
| Railway | SQLite on persistent volume |
| Cloudflare | SQLite-backed Durable Objects |
| Vercel | Remote SQLite-backed Supergranular service |

Cloudflare requires a runtime-specific implementation preserving atomic publication. Ephemeral serverless filesystems must not be used for durable storage. Implement deployment adapters as applications require them.

## 26. Non-goals

SQL query interfaces, relational schemas, PostgreSQL support, multiple SQL dialects, graph query languages, vector/full-text search, distributed consensus, replication, branch merging, reactive subscriptions, agent execution, computation scheduling, custom disk management and custom WAL are outside initial scope unless demonstrated requirements justify reconsideration.

## 27. Initial implementation milestones

1. **M1 — Semantic contract:** public interface, ordering, revisions, concurrency and conformance fixtures.
2. **M2 — Reference model:** simple in-memory versioned ordered map as behavioral oracle.
3. **M3 — Prolly Tree core:** immutable nodes, canonical encoding, deterministic chunking, reads, mutations, scans and diffs; validate against reference.
4. **M4 — SQLite persistence:** blocks, publication, initialization, reopening and crash recovery.
5. **M5 — Agent integration:** GhostWriter annotations and Reply Guy workloads; evolve applications and storage in parallel.
6. **M6 — Format stabilization:** binary compatibility, realistic benchmarks and migration semantics.
7. **M7 — Blood implementation:** begin when language and tooling are ready.

## 28. Open specification decisions

| Decision | Status |
|---|---|
| SQLite persistence | Committed |
| Prolly Tree engine | Committed |
| Binary keys and values | Proposed contract |
| Bytewise key ordering | Proposed contract |
| Linear revision history | Initial scope |
| Whole-head optimistic concurrency | Initial scope |
| Canonical binary encoding | To specify |
| Hash algorithm | To select |
| Chunking algorithm | To specify |
| Node size limits | To benchmark |
| Maximum key and value sizes | To specify |
| Revision retention | To specify |
| Garbage collection | Deferred |
| Snapshot resource lifecycle | To specify |
| Commit retry and uncertain outcomes | To specify |
| Cache policy | To benchmark |
| Blood interoperability | Deferred |
| Cloudflare integration | To validate |

Until retention and garbage collection are specified, retain all committed revisions and their reachable blocks.

## 29. Acceptance criteria

- Explicitly documented storage semantics and implemented public interface.
- Prolly Trees provide immutable versioned state; SQLite provides durable persistence.
- Correct atomic commits, conflict detection, historical snapshots and diffs.
- Passing conformance suite.
- Persistent state survives restarts; crash recovery is verified.
- GhostWriter and Reply Guy exercise public interfaces.
- Realistic workload benchmarks exist.
- No application semantics embedded in storage.
- Architecture remains portable to Blood.

## 30. Governing principle

Supergranular/storage is not an application database, graph database or agent framework. It is a small, deterministic, versioned storage foundation from which more sophisticated intelligent systems can be constructed.

**SQLite owns physical persistence. Prolly Trees own persistent state representation. Supergranular/storage owns versioning semantics. Higher layers own knowledge and computation.**

## Draft decision notes

Additional proposed decisions: atomic block insertion and root publication through one persistence operation; no-op commits create revisions; binary keys ordered by unsigned bytes; linear history and whole-head optimistic concurrency; initial retention of all revisions; ordered-map reference model for differential testing; full SQLite durability where supported.

These decisions are revisable. This is an architectural specification, not a finalized on-disk format specification. No implementation or repository changes have been made. Maintain binary format, algorithms and conformance fixtures as separate subordinate specifications.
