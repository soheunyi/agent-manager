import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("fences independent second opinions without replacing the original review or authorizing merges", async () => {
  await promisify(execFile)("python3", ["-I", "-B", "test/pr_review_second_opinion.py"]);
});
