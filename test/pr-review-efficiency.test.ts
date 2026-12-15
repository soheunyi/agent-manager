import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("shares instructions and comparison evidence without sharing review claims", async () => {
  await promisify(execFile)("python3", ["-B", "test/pr_review_efficiency.py"]);
});
