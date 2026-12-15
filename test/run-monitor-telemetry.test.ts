import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";

it("verifies pr_review.py event ledger and status --timing", async () => {
  await promisify(execFile)("python3", [resolve("test/run_monitor_telemetry.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
}, 30_000);
