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
```

Dependencies: compute -> storage; discovery -> compute (and storage where necessary); engine -> storage, compute, discovery. Lower-level packages never depend on engine. Applications can use packages independently. Engine is a composition and authority boundary, not another data transformation layer.

### Storage (existing)

Preserve the current [storage semantics](storage/semantics.md), canonical Prolly Trees, immutable revisions, structural sharing and SQLite persistence. Use the existing Blood API: head, snapshot, get, scan, commit with expected revision, diff and retention. Keep the WASM/TypeScript host interface and conformance suite. Do not introduce a graph store until a consumer demonstrates the need.

### Compute (next)

A producer is an ordinary Blood function with a declared input/output contract and explicit service requirements. Start with statically registered functions; derives and dynamic loading are optional later integration mechanisms.

A demand identifies a typed value and its arguments. Resolve finds a producer, checks a prior materialization, and evaluates only when necessary. Record observed reads and nested resolutions, producer version, configuration and external evidence identities. Persist result and dependency metadata atomically. Validate against the current relevant inputs before publication; retry or discard on conflicts. Detect cycles and deduplicate in-flight work. Never hold a storage write transaction across inference or network calls.

External observations have explicit freshness policies. Model calls are nondeterministic effects: record their request, response and configuration; distinguish replay from fresh execution. A failed or partial run is not a successful materialization. Preserve provenance and distinguish absent evidence from failed retrieval.

### Discovery (later)

When a demand cannot be satisfied, discovery may propose a producer. It receives the required contract, available types and capabilities, and evaluation criteria. It generates Blood source, not privileged runtime instructions.

Candidates are immutable, versioned artifacts. Compile with a pinned toolchain, test in isolation, evaluate against application-specific criteria, and request promotion. Discovery does not grant permissions, change trusted code or activate candidates itself. Compilation is not evidence of semantic correctness. Discovery's own work may be represented as compute producers, with bounded recursion and explicit budgets.

### Engine (trusted runtime)

Engine assembles storage, compute, discovery and host services. It owns application lifecycle, recovery, capability provisioning, cancellation, resource budgets, execution isolation and authorization of producer activation/rollback. Compute owns dependency semantics; engine does not duplicate the scheduler or storage.

The trusted computing base includes engine, storage and critical compute logic, compiler/toolchain, sandbox and privileged host services. Generated producers and discovery outputs are untrusted. Blood types and effects help constrain programs but are not a substitute for process or WASM isolation. Generated code cannot directly access the database, secrets, compiler control plane or unrestricted network; it receives narrowly scoped mediated services. Only trusted code publishes results and activates versions.

Initial engine is a small composition library: open storage, register static producers, provision services, accept demands and manage lifecycle. Add durable job recovery as needed; add dynamic execution and promotion before enabling generated producers. Do not build a separate distributed orchestrator now.

## Application and deployment

A Blood application supplies domain schemas, initial producers, goals, evaluation criteria and service configuration. Its evolving producer registry and data persist across restarts. The trusted runtime and initial application are deployed conventionally; approved generated producers can be activated without redeploying the container.

Use a native Linux container as the first reference host, with a persistent volume, pinned Blood compiler and a separately isolated producer runner. Host adapters supply platform services; engine itself is deployment-independent. Existing Node and Cloudflare storage support remains intact. Cloudflare dynamic execution and remote compilation are future host options, not requirements for the first application.

Native storage currently documents a bsqlite mixed-client lost-commit bug ([upstream #4048](https://github.com/anomalyco/blood/issues/4048)). Use exclusive native database ownership, backups and restore tests. Storage is alpha; retain original source data independently.

## First vertical slice: Sales Intelligence

Develop the application in a separate repository against pinned Supergranular packages. Ingest existing authorized relationship and professional evidence, resolve a named person's investigation, and produce an evidence-linked opportunity report. Use real historical cases as evaluation fixtures without committing private data to this repository.

1. Implement static producer registration, resolve, dependency recording and atomic publication in compute.
2. Implement minimal engine composition and a Blood application entry point.
3. Integrate SI source ingestion and mediated inference/retrieval services; keep domain logic outside Supergranular.
4. Demonstrate repeat requests reuse valid materializations, changed evidence invalidates affected results only, unrelated updates do not recompute, and restart preserves state. Test conflicts, cycles, partial retrieval, cancellation and failures.
5. Prototype pinned runtime compilation and isolated execution with a narrow ABI. Demonstrate denial of unauthorized capabilities and resource exhaustion handling.
6. Implement discovery: generate, compile, evaluate, approve, register and reuse one previously missing producer. Demonstrate rejection and rollback.

## Non-goals and open questions

No storage rewrite, graph package, distributed scheduler, custom workflow language or mandatory cloud platform in the first milestone. No unrestricted self-modification.

Validate Blood service/ABI support, dynamic loading, sandbox integration and compiler isolation experimentally. Define exact typed key encoding, producer identity, dependency validation and recovery semantics in the compute specification before implementation. Decide promotion criteria with application evaluations. This document proposes boundaries and sequencing, not a verified implementation.
