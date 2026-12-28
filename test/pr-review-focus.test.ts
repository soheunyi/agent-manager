import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("limits focused follow-ups to supported low-risk changes", async () => {
  await promisify(execFile)("python3", ["-B", "test/pr_review_focus.py"]);
}, 30_000);
