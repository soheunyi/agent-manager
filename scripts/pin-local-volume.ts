import { pinLocalDataVolume } from "../server/registryWriter.ts";

if (process.argv.length !== 3 || process.argv[2] !== "--apply")
  throw Error("Read docs/server-dispatch.md before running with --apply");
console.log(await pinLocalDataVolume());
