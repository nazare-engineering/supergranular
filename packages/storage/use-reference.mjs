// Runs the package's tests on the TypeScript engine instead of the Blood one:
//
//     node --import ./use-reference.mjs --test "dist-test/*.test.js"
//
// A test's `./index.js` becomes `./reference/index.js`.
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    const fromTest = /\/dist-test\/[\w-]+\.test\.js$/.test(
      context.parentURL ?? "",
    );
    return next(
      specifier === "./index.js" && fromTest
        ? "./reference/index.js"
        : specifier,
      context,
    );
  },
});
