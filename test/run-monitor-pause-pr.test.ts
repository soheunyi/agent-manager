import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { it } from "vitest";

it("enforces durable per-PR pause and explicit resume across recovery, head changes, and gates (#169)", async () => {
  const home = mkdtempSync(join(tmpdir(), "am-pr-pause-"));
  try {
    await promisify(execFile)("python3", [resolve("test/run_monitor_pause_pr.py")], {
      env: { ...process.env, HOME: home, PYTHONDONTWRITEBYTECODE: "1" },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
