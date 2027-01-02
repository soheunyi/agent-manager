import { join } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The private research page for the phone. It has a folder of its own, so that the Hub reads this page and nothing of
// the normal one. The base is the address on the Hub (docs/phone-research-page.md).
const web = join(import.meta.dirname, "web");
export default defineConfig({
  root: join(web, "src/phoneResearch"),
  base: "/phone/research/",
  publicDir: join(web, "public"),
  plugins: [react()],
  build: {
    outDir: join(import.meta.dirname, "dist/phone-research"),
    emptyOutDir: true,
  },
});
