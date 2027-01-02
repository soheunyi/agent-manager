// The source modules also implement registry setup, capture and transfer. Keep those
// imports out of the standalone operator command, without editing the shared modules.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "vite";

const root = path.resolve(import.meta.dirname, "..");
const entry = "scripts/laptop-launcher.ts";
const allowed = new Set([
  entry, "shared/hubProtocol.ts", "server/registryError.ts", "server/auth.ts", "server/openFile.ts",
  "server/laptopFallback.ts", "server/laptopProjectIndex.ts", "server/researchMap.ts",
  "server/registryBackup.ts", "server/registryTransfer.ts",
]);

export async function buildLaptopLauncher(outDir: string) {
  const result = await build({
    root, configFile: false, envFile: false, publicDir: false, logLevel: "error",
    build: {
      ssr: entry, target: "node24", write: false, minify: false,
      rolldownOptions: { treeshake: { moduleSideEffects: false }, output: { format: "es" } },
    },
  });
  if (!("output" in result)) throw new Error("Expected one server build");
  const [file] = result.output;
  if (result.output.length !== 1 || file?.type !== "chunk" || file.dynamicImports.length ||
      file.imports.some(id => !id.startsWith("node:"))) throw new Error("Unexpected fallback dependency");
  for (const [name, source] of Object.entries(file.modules)) {
    if (source.renderedLength && !allowed.has(path.relative(root, name))) throw new Error("Unexpected fallback module: " + name);
  }
  mkdirSync(outDir, { recursive: true });
  const target = path.join(outDir, "laptop-launcher.mjs");
  writeFileSync(target, file.code);
  return target;
}

if (import.meta.main) await buildLaptopLauncher(path.join(root, "dist"));
