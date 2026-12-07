import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Several integration tests also start Node processes with wall-clock deadlines.
    maxWorkers: Math.min(4, availableParallelism()),
  },
});
