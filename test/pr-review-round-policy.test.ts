import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";

it("enforces non-test plan warning, continue-round prefixes, and brief scope", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_round_policy.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});
