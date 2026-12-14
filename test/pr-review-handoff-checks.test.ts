import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("rejects changed review evidence and skips superseded fixes after a hold", async () => {
  await promisify(execFile)("python3", ["test/pr_review_handoff_checks.py"], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});
