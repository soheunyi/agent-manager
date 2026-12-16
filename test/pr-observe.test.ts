// The PR observation helper is read-only. Its synthetic checks use a temporary ledger, no network and no workers.
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("pr_observe.py reports review work from synthetic input without writing or calling anything", async () => {
  const { stderr } = await promisify(execFile)("python3", [resolve("test/pr_observe.py")], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(stderr).toMatch(/OK/);
}, 60_000);
