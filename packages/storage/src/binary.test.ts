import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  decodeRevision,
  decodeTreeNode,
  encodeInternal,
  encodeLeaf,
  encodeRevision,
} from "./binary.js";
import { bytesToHex } from "./bytes.js";
import { hashBlock } from "./hash.js";

interface Fixtures {
  readonly vectors: {
    readonly emptyLeaf: { readonly data: string; readonly hash: string };
    readonly singleEntryLeaf: { readonly data: string; readonly hash: string };
    readonly singleChildInternal: {
      readonly data: string;
      readonly hash: string;
    };
    readonly genesisRevision: { readonly data: string; readonly hash: string };
  };
}

test("stable v1 empty-tree and genesis revision vectors", async () => {
  const fixtures = JSON.parse(
    await readFile(
      new URL("../../../conformance/storage/v1.json", import.meta.url),
      "utf8",
    ),
  ) as Fixtures;
  const emptyLeaf = encodeLeaf([]);

  assert.equal(bytesToHex(emptyLeaf), fixtures.vectors.emptyLeaf.data);
  assert.equal(
    bytesToHex(hashBlock(emptyLeaf)),
    fixtures.vectors.emptyLeaf.hash,
  );
  assert.deepEqual(decodeTreeNode(emptyLeaf), { entries: [], tag: "leaf" });

  const singleEntryLeaf = encodeLeaf([
    { key: Uint8Array.of(0x61), value: Uint8Array.of(0x62) },
  ]);
  assert.equal(
    bytesToHex(singleEntryLeaf),
    fixtures.vectors.singleEntryLeaf.data,
  );
  assert.equal(
    bytesToHex(hashBlock(singleEntryLeaf)),
    fixtures.vectors.singleEntryLeaf.hash,
  );

  const internal = encodeInternal([
    { hash: hashBlock(singleEntryLeaf), maxKey: Uint8Array.of(0x61) },
  ]);
  assert.equal(bytesToHex(internal), fixtures.vectors.singleChildInternal.data);
  assert.equal(
    bytesToHex(hashBlock(internal)),
    fixtures.vectors.singleChildInternal.hash,
  );

  const revision = encodeRevision({
    parent: null,
    root: hashBlock(emptyLeaf),
    sequence: 0n,
    timestamp: 0n,
  });
  assert.equal(bytesToHex(revision), fixtures.vectors.genesisRevision.data);
  assert.equal(
    bytesToHex(hashBlock(revision)),
    fixtures.vectors.genesisRevision.hash,
  );
  assert.deepEqual(decodeRevision(revision), {
    parent: null,
    root: hashBlock(emptyLeaf),
    sequence: 0n,
    timestamp: 0n,
  });
});
