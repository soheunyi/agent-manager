// Internal only. For changes the trusted operator calls this synchronously
// inside changeLocalMode's final reconciliation, after all other checks.
// The previously committed stage/drain blocks incompatible service startup.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { LocalMode } from "./registryWriter.ts";

export interface ReviewBinding {
  instance: string;
  workstream: string;
  generation: number;
}

// Only single-PR tickets prove completion. Group members can lose their ticket
// on supersession, and the dispatch row keeps only 300 characters of the brief.
// Never infer a complete group from the remaining ticket prefix matches.
export function finishedReview(agent: string, label: string) {
  const match = /^review-pr-(\d+)-([0-9a-f]{16})$/.exec(label);
  if (!match) return false;
  try {
    const db = new DatabaseSync(join(homedir(),".config","agent-manager","reviews","pr-review.db"),{readOnly:true});
    try {
      return !!db.prepare(`SELECT 1 FROM heads h JOIN reviews r USING(pr,sha) JOIN reviewers w USING(pr)
        WHERE h.pr=? AND h.ticket=? AND w.agent=? AND h.state='done' AND r.result IN ('clean','actionable')`)
        .get(Number(match[1]),match[2]!,agent);
    } finally { db.close(); }
  } catch { return false; }
}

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
