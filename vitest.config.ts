import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Only the agent's own tests. The demo fixture (demo/test-repo) is a
    // deliberately broken repo the agent triages — its failing tests are
    // the point, not a regression.
    include: ["tests/**/*.test.ts"],
  },
});
