import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { it } from "vitest";

it("ends review rounds on P3s alone, pairs large first reviews and stops the third round for the user", async () => {
  await promisify(execFile)("python3", ["-B", "test/pr_review_rounds.py"]);
}, 30_000);
