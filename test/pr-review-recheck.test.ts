import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("rechecks old findings after independent whole-comparison reviews", async () => {
  await promisify(execFile)("python3", ["-B", "test/pr_review_recheck.py"]);
});
