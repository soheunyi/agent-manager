// The PR inventory helper is read-only and reports opened, closed, draft and head-change transitions.
// Its synthetic checks use no ledger, network or workers.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("pr_observe.py reports inventory transitions from synthetic input without writing or calling anything", async () => {
  const { stderr } = await promisify(execFile)("python3", [resolve("test/pr_observe.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(stderr).toMatch(/OK/);
}, 60_000);
