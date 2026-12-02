import { defineConfig } from "vitest/config";

/**
 * Runs real-Chromium durable-delivery fault injection.
 * The suite file uses a `.browser.ts` suffix so the default unit config ignores it.
 * Use `npm run test:browser`.
 */
export default defineConfig({
  test: {
    include: ["test/browser/**/*.browser.ts"],
    testTimeout: 30_000,
    fileParallelism: false,
  },
});
