import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const project = (name, configPath, bindings) => ({
  // The random edits also run through TypeScript, which is slow on small machines.
  test: { name, include: [`test/${name}.test.js`], testTimeout: 30_000 },
  plugins: [
    cloudflareTest({ wrangler: { configPath }, miniflare: { bindings } }),
  ],
});

export default defineConfig({
  test: {
    projects: [
      project("durable-object", "./wrangler.jsonc", {}),
      project("benchmark", "./wrangler.benchmark.jsonc", {
        BENCHMARK_TOKEN: "test-token",
      }),
    ],
  },
});
