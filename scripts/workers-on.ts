// node scripts/workers-on.ts "Workstream name"
import { workersOn } from "../server/workersOn.ts";

try {
  if (process.argv.length > 3) throw Error('Put the workstream name in quotes: node scripts/workers-on.ts "Workstream name"');
  const { workstream, changed } = workersOn(process.argv[2]);
  console.log(`Workers are ${changed ? "now" : "already"} on for "${workstream}". Run npm start to continue.`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
