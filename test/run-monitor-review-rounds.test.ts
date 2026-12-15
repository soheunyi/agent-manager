import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";

it("verifies pr_review.py review-round policy and light-tier classification", async () => {
  await promisify(execFile)("python3", [resolve("test/run_monitor_review_rounds.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
}, 30_000);
