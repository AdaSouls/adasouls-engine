import { defineConfig } from "vitest/config";

// For test:fork -- the default config excludes *.fork.test.ts, which
// needs anvil (Foundry) and a Base Sepolia RPC to fork from.
export default defineConfig({
  test: {
    include: ["test/*.fork.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
