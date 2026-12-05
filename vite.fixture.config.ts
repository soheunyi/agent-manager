import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Isolated M1a fixture-only preview config.
// Intentionally has NO backend proxy, NO fallback to port 7777, and builds into dist-fixture/web.
export default defineConfig({
  root: "web",
  plugins: [react()],
  define: {
    "import.meta.env.VITE_FIXTURE_MODE": JSON.stringify("1"),
    "import.meta.env.VITE_FIXTURE_DATASET": JSON.stringify(process.env.AM_FIXTURE_DATASET ?? "default"),
  },
  build: {
    outDir: "../dist-fixture/web",
    emptyOutDir: true,
  },
  server: {
    host: "127.0.0.1",
    port: Number(process.env.AM_FIXTURE_PORT ?? "4173"),
    strictPort: false,
  },
  preview: {
    host: "127.0.0.1",
    port: Number(process.env.AM_FIXTURE_PORT ?? "4173"),
    strictPort: false,
  },
});
