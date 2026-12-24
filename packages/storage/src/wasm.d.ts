// TypeScript's own declarations of these are in its DOM library, which this package doesn't use.
declare namespace WebAssembly {
  class Module {
    constructor(bytes: Uint8Array);
  }
  class Instance {
    constructor(
      module: Module,
      imports: Record<string, Record<string, (...args: never[]) => unknown>>,
    );
    readonly exports: unknown;
  }
  class RuntimeError extends Error {}
}

declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
