import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";

it("verifies pr_review.py ledger events, timing, review rounds, light tier and wake skip", async () => {
  await promisify(execFile)("python3", [resolve("test/run_monitor_review.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
}, 30_000);
