// Host operator only. No pane is ever started, stopped or prompted here.
import { homedir } from "node:os";
import { operatorCoordinator } from "../server/hubWorkstreams.ts";
import { uniqueId } from "../shared/hubProtocol.ts";

async function run(args: string[]) {
  const [op, ws, instance, gen, a, b] = args;
  if (ws && uniqueId.test(ws)) {
    if (op === "status" && args.length === 2) return operatorCoordinator(homedir(), { ws, op });
    const generation = Number(gen);
    if (
      args.length === 6 &&
      instance &&
      uniqueId.test(instance) &&
      Number.isSafeInteger(generation) &&
      generation >= 0 &&
      String(generation) === gen &&
      a &&
      b
    ) {
      if (op === "bind") return operatorCoordinator(homedir(), { ws, op, instance, generation, pane: a, session: b });
      if (op === "release" && a === "--confirmed-stopped")
        return operatorCoordinator(homedir(), { ws, op, instance, generation, confirmedStopped: b });
    }
  }
  throw new Error(
    "Expected status WORKSTREAM, bind WORKSTREAM INSTANCE GENERATION PANE SESSION, or release WORKSTREAM INSTANCE GENERATION --confirmed-stopped AGENT",
  );
}
try {
  console.log(JSON.stringify(await run(process.argv.slice(2))));
} catch (err) {
  console.error(err instanceof Error ? err.message : "Coordinator operation failed");
  process.exitCode = 2;
}
