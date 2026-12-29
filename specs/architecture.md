# Supergranular architecture

Status: proposed.

Supergranular is infrastructure for intelligent software. A Blood application describes computations; Supergranular persists their inputs and outputs, maintains their dependencies, and can discover new computations. Sales Intelligence is the first reference application.

## Packages

```text
blood/
  storage/    versioned state
  compute/    incremental computation
  discovery/  program synthesis
  engine/     trusted runtime and policy
  harness/    optional producer-local reasoning library
  studio/     optional inspection and management application
```

Compute depends on storage. Discovery depends on compute. Engine assembles all three and controls access to host services. Lower-level packages never depend on engine. Applications can use storage or compute independently. Harness and Studio are proposed additions, not prerequisites for the core. The tree describes logical package boundaries; distribution and frontend layout may differ.

Discovery uses compute's public contracts. Compute keeps its keys, dependency records and materialization format private. If discovery needs durable candidate history, engine supplies a narrow interface for saving and retrieving candidates.

### Storage (existing)

Preserve the current [storage semantics](storage/semantics.md), canonical Prolly Trees, immutable revisions, structural sharing and SQLite persistence. Use the existing Blood API: head, snapshot, get, scan, commit with expected revision, diff and retention. Keep the WASM/TypeScript host interface and conformance suite. Do not introduce a graph store until a consumer demonstrates the need.

### Compute (next)

A producer is an ordinary Blood function with a declared input/output contract and explicit service requirements. Start with statically registered functions; derives and dynamic loading are optional later integration mechanisms.

A demand identifies a typed value and its arguments. Resolve finds a producer, checks any cached result and evaluates only when necessary. Detect cycles and deduplicate in-flight work. Never hold a storage write transaction across inference or network calls.

**Dependencies.** Read from a consistent snapshot. Record each point read and its observed value or absence. For range and prefix scans, record the bounds, direction, limit and a fingerprint of the ordered results, including empty results. An insertion can change a scan even when every previously returned key is unchanged. Track nested resolutions, producer version, configuration and external evidence identities alongside these reads.

**Publication.** Commit the result and dependency records together using the snapshot revision as the expected head. On conflict, revalidate the dependencies and publication preconditions against a fresh snapshot. If they still hold, retry the same result using that snapshot's revision. An unrelated write must not trigger another model call. If inputs changed, discard the stale result and resolve again. Bound retries and honor cancellation.

**Retention.** Compute identifies the revisions needed by active work, provenance, replay and rollback. Persist retention requirements that must survive restart alongside the corresponding records. The storage owner coordinates collection with active readers and passes required revision IDs to `collect_garbage`. An open snapshot protects its data only when collection runs through the same storage handle.

External observations have explicit freshness policies. Model calls are nondeterministic effects: record their request, response and configuration; distinguish replay from fresh execution. A failed or partial run is not a successful materialization. Preserve provenance and distinguish absent evidence from failed retrieval.

### Discovery (later)

When a demand cannot be satisfied, discovery may propose a producer. It receives the required contract, available types and capabilities, and evaluation criteria. It generates Blood source, not privileged runtime instructions.

Candidates are immutable, versioned artifacts. Compile with a pinned toolchain, test in isolation, evaluate against application-specific criteria, and request promotion. Discovery does not grant permissions, change trusted code or activate candidates itself. Compilation is not evidence of semantic correctness. Discovery's own work may be represented as compute producers, with bounded recursion and explicit budgets.

### Engine (trusted runtime)

Engine assembles storage, compute, discovery and host services. It owns application lifecycle, recovery, capability provisioning, cancellation, resource budgets, execution isolation and authorization of producer activation/rollback. Compute owns dependency semantics; engine does not duplicate the scheduler or storage.

The trusted computing base includes engine, storage and critical compute logic, compiler/toolchain, sandbox and privileged host services. Generated producers and discovery outputs are untrusted. Blood types and effects help constrain programs but are not a substitute for process or WASM isolation. Generated code cannot directly access the database, secrets, compiler control plane or unrestricted network; it receives narrowly scoped mediated services. Only trusted code publishes results and activates versions.

Initial engine is a small composition library: open storage, register static producers, provision services, accept demands and manage lifecycle. Add durable job recovery as needed; add dynamic execution and promotion before enabling generated producers. Do not build a separate distributed orchestrator now.

### Harness (optional library)

Harness provides reusable reasoning primitives inside individual producers: hypothesis generation, isolated reasoning contexts, evidence and justification tracking, challenge and revision, and bounded investigation loops. It does not schedule dependencies between producers or own application lifecycle. Start with SI-specific implementations and extract stable abstractions after evaluation.

Producer-local reasoning state can persist through mediated compute/storage interfaces. Other producers may consume explicitly exposed results or authorized inspection projections; they need not depend on private reasoning state. Engine remains responsible for capability enforcement and compute for publication and invalidation.

### Studio (optional application)

Studio is the human-facing development and operations environment. It consumes public, versioned inspection and management interfaces, never private storage keys or compute internals. Applications run independently of Studio. Start alongside compute and minimal engine, before discovery.

Initial scope: knowledge and revision explorer, producer registry, dependency visualization, execution history and failures, manual demand invocation, inference cost and latency. Later add candidate source and evaluation review, authorized promotion and rollback, capability configuration, and producer-exposed evidence and hypotheses. Engine enforces authorization for every management action; Studio is not a trusted execution authority. Redact secrets and restrict sensitive traces and evidence by access policy.

### Blood ecosystem reuse

Prefer Blood-native primitives over parallel framework abstractions. Evaluate first-party services/layers, structured concurrency, scheduling, HTTP/MCP, configuration, telemetry, graph algorithms, verification, CLI and compiler facilities. Evaluate type-o for inference and structured tool calls. Consider Blood ui.web or a React frontend for Studio; do not commit to a UI stack before a prototype.

Keep inference, service adapters, evaluation, compilation and server interfaces small and extract independent packages only when actual consumers justify them. Persistent graph semantics remain conditional. Pin compiler and dependency versions, verify licenses and compatibility, run conformance and failure tests, and isolate generated code independently of language-level effects. Ecosystem candidates are not approved dependencies; availability on development branches does not establish compatibility with the pinned toolchain.

## Application and deployment

A Blood application supplies domain schemas, initial producers, goals, evaluation criteria and service configuration. Its evolving producer registry and data persist across restarts. The trusted runtime and initial application are deployed conventionally; approved generated producers can be activated without redeploying the container.

Use a native Linux container as the first reference host, with a persistent volume, pinned Blood compiler and a separately isolated producer runner. Host adapters supply platform services; engine itself is deployment-independent. Existing Node and Cloudflare storage support remains intact. Cloudflare dynamic execution and remote compilation are future host options, not requirements for the first application.

Use exclusive native database ownership. With Blood 0.0.22, opening a file through `bsqlite` while SQLite had it open could lose a committed write. [Upstream #4048](https://github.com/anomalyco/blood/issues/4048) is closed. Keep the restriction until a regression test verifies concurrent access with the pinned Blood 0.0.25 toolchain. Test backup and restore, and retain original source data independently while storage is in alpha.

## First vertical slice: Sales Intelligence

Develop the application in a separate repository against pinned Supergranular packages. Ingest existing authorized relationship and professional evidence, resolve a named person's investigation, and produce an evidence-linked opportunity report. Use real historical cases as evaluation fixtures without committing private data to this repository.

1. Implement static producer registration, resolve, dependency recording and atomic publication in compute.
2. Implement minimal engine composition and a Blood application entry point.
3. Integrate SI source ingestion and mediated inference/retrieval services; keep domain logic outside Supergranular.
4. Verify that repeated demands reuse results across restarts. Insert a previously missing key and add a record inside a scanned range. Each change should invalidate only affected results. Race publication with an unrelated write and verify that inference runs once. Test conflicting inputs, retention across collection and restart, cycles, partial retrieval, cancellation and failures.
5. Prototype pinned runtime compilation and isolated execution with a narrow ABI. Demonstrate denial of unauthorized capabilities and resource exhaustion handling.
6. Build the initial Studio against public inspection and demand interfaces; verify that application execution works without Studio. Extract reusable producer-local harness primitives only after SI experiments establish their value.
7. Implement discovery: generate, compile, evaluate, approve, register and reuse one previously missing producer. Demonstrate rejection and rollback.

## Non-goals and open questions

No storage rewrite, graph package, distributed scheduler, custom workflow language or mandatory cloud platform in the first milestone. No unrestricted self-modification.

Before implementing compute, specify typed key encoding, producer identity, dependency validation, conflict retries, retention and recovery in `specs/compute/semantics.md`.

Validate Blood service and ABI support, dynamic loading, sandbox integration and compiler isolation experimentally. Decide promotion criteria with application evaluations. This document proposes boundaries and sequencing, not a verified implementation.
