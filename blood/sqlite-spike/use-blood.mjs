// Runs @supergranular/storage's own compiled tests against the Blood engine:
//
//     node --import ./blood/sqlite-spike/use-blood.mjs --test packages/storage/dist-test/memory.test.js
//
// A test's `./index.js` becomes package-index.mjs. Anything it imports from other files, such as
// ./engine.js, stays TypeScript.
import { registerHooks } from "node:module";

const replacement = new URL("package-index.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "./index.js" &&
      /\/dist-test\/[\w-]+\.test\.js$/.test(context.parentURL ?? "")
    )
      return { url: replacement, shortCircuit: true };
    return next(specifier, context);
  },
});
