import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("holds legacy full verdicts for Main, rejects unstable and allows behind", async () => {
  await promisify(execFile)("python3", ["test/pr_review_legacy.py"], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});
