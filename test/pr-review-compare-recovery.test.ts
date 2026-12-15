import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("defers missing path evidence and reconciles a lost second publication", async () => {
  await promisify(execFile)("python3", ["test/pr_review_compare_recovery.py"], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});
