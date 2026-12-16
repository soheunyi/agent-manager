import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("fences review effects across transfer and rollback with one locked ledger", async () => {
  await promisify(execFile)("python3", ["-I", "-B", "test/pr_review_writer.py"]);
});
