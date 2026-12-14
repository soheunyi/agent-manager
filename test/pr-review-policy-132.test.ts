import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";

it("keeps review risk, round holds and batch approval consistent across coordinator rotation", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_policy_132.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
});
