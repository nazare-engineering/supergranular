# Storage performance measurements

Apple M2, Node v26.15.1, bundled WASM, 2026-12-26. Baseline peak process RSS for the full audit was 455,424 KiB across all fixtures.

```sh
pnpm build
node benchmarks/storage/audit.mjs --large
node benchmarks/storage/contention.mjs
```

Omit `--large` to skip the two largest GC runs. Add `--json` for machine-readable audit rows.

## Method

One warmup and 20 samples per operation, nearest-rank percentiles. GC runs once per freshly populated database. Times include instrumentation and result checks. Counts and transaction body times are medians. SQL counts cover engine service calls including read views, excluding connection setup and transaction control. Block reads count SELECT data calls including revision records. KiB measures BLOB results returned by SQL to the host. Transaction body excludes BEGIN and COMMIT.

Numeric prefixes for replacements and appends give initial tree size. Keys are eight decimal digits with 128-byte values. Replacements touch consecutive keys starting at zero. Append diffs compare the last two revisions. The 10k consumption test replaces 10,000 values. Payload labels give value size in bytes. History stops after the first result following 5,000 updates. GC keeps the latest revision. The two largest GC fixtures use empty commits sharing one tree. File-backed SQLite is the default unless labeled memory.

## Baseline

| Workload | p50 ms | p95 ms | SQL calls | Block reads | KiB read | Transaction body ms |
|---|---:|---:|---:|---:|---:|---:|
| 1000 replace 1 | 0.251 | 0.352 | 11 | 5 | 9.1 | 0.145 |
| 1000 replace 31 | 0.241 | 0.27 | 11 | 5 | 9.1 | 0.125 |
| 1000 replace 32 | 0.244 | 0.288 | 11 | 5 | 9.1 | 0.129 |
| 1000 replace 33 | 0.337 | 0.621 | 16 | 10 | 18.6 | 0.208 |
| 1000 replace 64 | 0.428 | 0.475 | 18 | 11 | 27.7 | 0.318 |
| 1000 append | 0.242 | 0.323 | 16 | 10 | 12.8 | 0.17 |
| 1000 diff append | 1.744 | 1.892 | 72 | 72 | 292.7 | 0 |
| 10000 replace 1 | 0.273 | 0.641 | 13 | 6 | 9.5 | 0.141 |
| 10000 replace 31 | 0.271 | 0.313 | 13 | 6 | 9.5 | 0.139 |
| 10000 replace 32 | 0.259 | 0.306 | 13 | 6 | 9.5 | 0.168 |
| 10000 replace 33 | 0.821 | 1.111 | 53 | 46 | 31.1 | 0.711 |
| 10000 replace 64 | 0.872 | 0.949 | 55 | 47 | 40.2 | 0.753 |
| 10000 append | 0.756 | 0.785 | 53 | 46 | 30.2 | 0.659 |
| 10000 diff append | 16.484 | 17.685 | 637 | 637 | 2870.8 | 0 |
| 10k diff consume 1 | 36.891 | 41.237 | 1270 | 1270 | 5741.2 | 0 |
| 10k diff consume 10000 | 41.631 | 45.826 | 1270 | 1270 | 5741.2 | 0 |
| 100000 replace 1 | 0.415 | 0.603 | 15 | 7 | 9.9 | 0.273 |
| 100000 replace 31 | 0.352 | 0.415 | 15 | 7 | 9.9 | 0.249 |
| 100000 replace 32 | 0.374 | 0.454 | 15 | 7 | 9.9 | 0.244 |
| 100000 replace 33 | 6.32 | 6.432 | 395 | 387 | 153.8 | 6.198 |
| 100000 replace 64 | 6.562 | 7.434 | 397 | 388 | 162.8 | 6.413 |
| 100000 append | 6.136 | 6.302 | 396 | 388 | 146.9 | 6.028 |
| 100000 diff append | 188.444 | 201.037 | 6208 | 6208 | 28647.4 | 0 |
| 65520 has | 0.462 | 0.507 | 2 | 2 | 128 | 0 |
| 65520 get | 0.463 | 0.482 | 2 | 2 | 128 | 0 |
| 65520 scan one | 0.25 | 0.267 | 1 | 1 | 64 | 0 |
| 65521 has | 0.461 | 0.491 | 2 | 2 | 128 | 0 |
| 65521 get | 0.455 | 0.486 | 2 | 2 | 128 | 0 |
| 65521 scan one | 0.471 | 0.489 | 2 | 2 | 128 | 0 |
| 65536 has | 0.463 | 0.492 | 4 | 4 | 128.1 | 0 |
| 65536 get | 0.468 | 0.518 | 4 | 4 | 128.1 | 0 |
| 65536 scan one | 0.487 | 0.524 | 4 | 4 | 128.1 | 0 |
| 1048576 has | 7.291 | 7.529 | 4 | 4 | 2048.1 | 0 |
| 1048576 get | 7.642 | 11.311 | 4 | 4 | 2048.1 | 0 |
| 1048576 scan one | 7.647 | 8.247 | 4 | 4 | 2048.1 | 0 |
| file history first | 0.304 | 0.341 | 65 | 64 | 5.7 | 0 |
| file GC 10002 blocks | 27.597 | - | 10009 | 2 | 312.7 | 25.168 |
| memory history first | 23.922 | 25.599 | 10003 | 10002 | 879.1 | 0 |
| memory GC 10002 blocks | 22.661 | - | 10009 | 2 | 312.7 | 22.599 |
| memory GC 100000 | 258.669 | - | 100016 | 2 | 3125.1 | 257.002 |
| memory GC 1000000 | 2537.489 | - | 1000106 | 2 | 31250.1 | 2511.13 |

## Competing writer

A worker attempts BEGIN IMMEDIATE after the first writer acquires its transaction on a 100,000-entry file. The worker rolls back immediately. Waits include SQLite busy-handler backoff and depend on worker scheduling.

| Edits | p50 ms | p95 ms |
|---|---:|---:|
| 1 | 1.288 | 1.302 |
| 33 | 10.049 | 10.062 |
| 10,000 | 41.297 | 41.341 |

## After incremental tree and host changes

The default suite was rerun after moving diff page accounting into the bridge. The last two rows come from the large run immediately before that refactor. Peak RSS for the large run was 418,000 KiB. These local results include a single GC sample per size. Transaction body timing includes read preparation and does not isolate writer lock duration.

| Workload | p50 ms | p95 ms | SQL calls | Block reads | KiB read | Transaction body ms |
|---|---:|---:|---:|---:|---:|---:|
| 1000 replace 1 | 0.267 | 0.349 | 11 | 5 | 9.1 | 0.155 |
| 1000 replace 31 | 0.24 | 0.285 | 11 | 5 | 9.1 | 0.137 |
| 1000 replace 32 | 0.26 | 0.284 | 11 | 5 | 9.1 | 0.138 |
| 1000 replace 33 | 0.253 | 0.348 | 11 | 5 | 9.1 | 0.137 |
| 1000 replace 64 | 0.351 | 0.386 | 13 | 6 | 18.2 | 0.24 |
| 1000 append | 0.165 | 0.192 | 11 | 5 | 3.2 | 0.09 |
| 1000 diff append | 0.209 | 0.272 | 8 | 8 | 9.2 | 0 |
| 10000 replace 1 | 0.297 | 0.32 | 13 | 6 | 9.5 | 0.152 |
| 10000 replace 31 | 0.29 | 0.61 | 13 | 6 | 9.5 | 0.165 |
| 10000 replace 32 | 0.271 | 0.302 | 13 | 6 | 9.5 | 0.171 |
| 10000 replace 33 | 0.266 | 0.292 | 13 | 6 | 9.5 | 0.168 |
| 10000 replace 64 | 0.382 | 0.513 | 15 | 7 | 18.6 | 0.258 |
| 10000 append | 0.24 | 0.362 | 13 | 6 | 8.1 | 0.154 |
| 10000 diff append | 0.174 | 0.366 | 9 | 9 | 1.2 | 0 |
| 10k diff consume 1 | 0.653 | 0.754 | 20 | 20 | 72.9 | 0 |
| 10k diff consume 10000 | 27.304 | 27.944 | 972 | 972 | 3474.2 | 0 |
| 100000 replace 1 | 0.392 | 0.445 | 15 | 7 | 9.9 | 0.263 |
| 100000 replace 31 | 0.354 | 0.407 | 15 | 7 | 9.9 | 0.25 |
| 100000 replace 32 | 0.362 | 0.448 | 15 | 7 | 9.9 | 0.251 |
| 100000 replace 33 | 0.361 | 0.432 | 15 | 7 | 9.9 | 0.254 |
| 100000 replace 64 | 0.471 | 0.536 | 17 | 8 | 19 | 0.342 |
| 100000 append | 0.291 | 0.342 | 15 | 7 | 2.3 | 0.183 |
| 100000 diff append | 0.285 | 0.322 | 12 | 12 | 5.9 | 0 |
| 65520 has | 0.231 | 0.248 | 1 | 1 | 64 | 0 |
| 65520 get | 0.242 | 0.263 | 1 | 1 | 64 | 0 |
| 65520 scan one | 0.266 | 0.295 | 1 | 1 | 64 | 0 |
| 65521 has | 0.227 | 0.232 | 1 | 1 | 64 | 0 |
| 65521 get | 0.244 | 0.282 | 1 | 1 | 64 | 0 |
| 65521 scan one | 0.255 | 0.271 | 1 | 1 | 64 | 0 |
| 65536 has | 0.006 | 0.007 | 1 | 1 | 0.1 | 0 |
| 65536 get | 0.243 | 0.26 | 2 | 2 | 64.1 | 0 |
| 65536 scan one | 0.261 | 0.278 | 2 | 2 | 64.1 | 0 |
| 1048576 has | 0.004 | 0.006 | 1 | 1 | 0.1 | 0 |
| 1048576 get | 3.811 | 4.133 | 2 | 2 | 1024.1 | 0 |
| 1048576 scan one | 3.878 | 3.97 | 2 | 2 | 1024.1 | 0 |
| file history first | 0.295 | 0.357 | 65 | 64 | 5.7 | 0 |
| file GC 10002 blocks | 11.695 | - | 15 | 2 | 312.7 | 10.538 |
| memory history first | 0.16 | 0.171 | 65 | 64 | 5.7 | 0 |
| memory GC 10002 blocks | 9.266 | - | 15 | 2 | 312.7 | 9.214 |
| memory GC 100000 | 84.438 | - | 103 | 2 | 3125.1 | 83.65 |
| memory GC 1000000 | 854.333 | - | 983 | 2 | 31250.1 | 836.649 |

### Competing writer after deferred transactions

The probe starts after the first successful write, when SQLite has acquired the lock. The baseline started after BEGIN IMMEDIATE. This change excludes the first write itself from the new waiting interval. Scheduling and SQLite backoff affect both runs.

| Edits | p50 ms | p95 ms |
|---|---:|---:|
| 1 | 1.278 | 1.309 |
| 33 | 1.286 | 1.293 |
| 10,000 | 22.557 | 22.594 |
