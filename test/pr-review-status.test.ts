// Issue #74: a coordinator pane that shows Codex's read-only chat counts as stopped, the server does not
// resume a Codex coordinator whose chat another app holds, and the alert points Main to the review status.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("pr_review.py status lists waiting heads without writing or locking the ledger", async () => {
  await promisify(execFile)("python3", [resolve("test/pr_review_status.py")], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
});
