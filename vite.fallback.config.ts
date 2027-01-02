import { join } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Notes and History of the laptop while the Hub is away. It has a folder of its own, so the server of that mode
// serves this page and nothing of the normal one.
export default defineConfig({
  root: "web",
  plugins: [react(), {
    // The shared client brings the invented data of the fixture build along. Here it is left out, and a request that
    // does not go through the client of this page fails.
    name: "without-fixtures",
    enforce: "pre",
    load: (id) => id === join(import.meta.dirname, "web/src/fixtureMode.ts")
      ? 'export const getRuntimeFixture = () => { throw new Error("This page has no other way to a server."); };'
      : null,
  }],
  build: {
    outDir: "../dist/laptop-fallback",
    emptyOutDir: true,
    rolldownOptions: { input: join(import.meta.dirname, "web/laptop-fallback.html") },
  },
});
