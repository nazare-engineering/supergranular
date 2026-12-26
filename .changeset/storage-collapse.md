---
"@supergranular/storage": patch
---

Collapse reused single-child branches after large deletions so the root matches a full rebuild. TypeScript distinguishes tree roots from revision IDs while accepting raw byte arrays. The persisted format remains v2.
