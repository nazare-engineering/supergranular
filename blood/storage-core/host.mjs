// Minimal Node host for supergranular-core.wasm.
const FAILURES = {
  [-1]: "bad output length",
  [-2]: "malformed entries",
  [-3]: "keys must be strictly ordered",
};

export async function loadCore(wasm) {
  const { instance } = await WebAssembly.instantiate(wasm, {});
  const api = instance.exports;
  api.__wasm_call_ctors?.();

  function call(name, input, outputLength) {
    // Never pass a null pointer or a zero-size allocation.
    const inputSize = Math.max(input.length, 1);
    const inputPtr = api.blood_alloc(inputSize, 16) >>> 0;
    if (inputPtr === 0) throw new Error("Wasm allocation failed");
    const outputPtr = api.blood_alloc(outputLength, 16) >>> 0;
    if (outputPtr === 0) {
      api.blood_free(inputPtr, inputSize);
      throw new Error("Wasm allocation failed");
    }
    // A trap skips these frees on purpose: discard the instance after one.
    new Uint8Array(api.memory.buffer).set(input, inputPtr);
    const status = api[name](inputPtr, input.length, outputPtr, outputLength);
    // Memory may have grown, so take a fresh view.
    const output = new Uint8Array(api.memory.buffer).slice(
      outputPtr,
      outputPtr + outputLength,
    );
    api.blood_free(outputPtr, outputLength);
    api.blood_free(inputPtr, inputSize);
    if (status !== 1) {
      throw new Error(`${name}: ${FAILURES[status] ?? `status ${status}`}`);
    }
    return output;
  }

  return {
    hashBlock: (data) => call("supergranular_hash_block", data, 32),
    encodeLeaf(entries) {
      const input = frameEntries(entries);
      return call("supergranular_encode_leaf", input, input.length + 9);
    },
  };
}

function frameEntries(entries) {
  const fields = entries.flatMap(({ key, value }) => [key, value]);
  const framed = new Uint8Array(
    fields.reduce((size, field) => size + 4 + field.length, 0),
  );
  const view = new DataView(framed.buffer);
  let offset = 0;
  for (const field of fields) {
    view.setUint32(offset, field.length);
    framed.set(field, offset + 4);
    offset += 4 + field.length;
  }
  return framed;
}
