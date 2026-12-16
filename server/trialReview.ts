// Internal only. For changes the trusted operator calls this synchronously
// inside changeLocalMode's final reconciliation, after all other checks.
// The previously committed stage/drain blocks incompatible service startup.
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { LocalMode } from "./registryWriter.ts";
import type { ReviewBinding } from "./reviewRuntime.ts";

const path = fileURLToPath(new URL("../plugin/skills/agent-manager", import.meta.url));
const bridge = `
import json, sys
sys.path.insert(0, sys.argv[1])
from pr_trial import change
print(json.dumps(change(*json.load(sys.stdin))))
`;

export function trialReview(mode: Readonly<LocalMode>, operation: "activate" | "rollback" | "verify" | "drain"): ReviewBinding | null {
  const child = spawnSync("python3", ["-I", "-B", "-c", bridge, path], {
    env: { HOME: homedir(), PATH: process.env.PATH },
    input: JSON.stringify([mode.instance, mode.workstream, mode.generation, operation]),
    timeout: 15_000, maxBuffer: 4096, encoding: "utf8",
  });
  if (child.status !== 0 || child.error) throw Error("Local review handover unconfirmed");
  const receipt = JSON.parse(child.stdout);
  if (receipt === null && operation === "rollback" && mode.phase === "staged") return null;
  if (!receipt || typeof receipt.instance !== "string" || !receipt.instance.trim() ||
      receipt.workstream !== mode.workstream || !Number.isSafeInteger(receipt.generation) ||
      receipt.generation < 1) throw Error("Invalid review writer receipt");
  return receipt;
}
