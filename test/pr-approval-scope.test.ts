import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("asks for merge approval only for stored data, the approval rules or an unreadable diff", async () => {
  await promisify(execFile)("python3", ["-I", "-B", "test/pr_approval_scope.py"]);
});
