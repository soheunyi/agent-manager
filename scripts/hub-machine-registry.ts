import { inspectGeneration, prepareGeneration } from "../server/offlineMachineRegistry.ts";

function run(args: string[]) {
  const [op, file, flag, sha256, local, destination] = args;
  if (file && flag === "--sha256" && sha256) {
    if (op === "inspect" && args.length === 4) return inspectGeneration({ image: file, sha256 });
    if (op === "prepare" && args.length === 6 && local && destination)
      return prepareGeneration(file, sha256, local, destination);
  }
  throw new Error("Expected prepare BACKUP_DIR --sha256 HEX MACHINE NEW_DIR or inspect IMAGE --sha256 HEX");
}

try {
  console.log(JSON.stringify(run(process.argv.slice(2))));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Generation failed");
  process.exitCode = 2;
}
