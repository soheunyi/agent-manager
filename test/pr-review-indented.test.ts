import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("distinguishes indented review examples while preserving evidence and holds", async () => {
  await promisify(execFile)("python3", ["-I", "-B", "test/pr_review_indented.py"]);
});
