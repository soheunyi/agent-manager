import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCodexUsage } from "../server/usage.ts";

const NOW = 1_800_000_000_000;
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codex-usage-resumed-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeRollout(day: string, name: string, timestampMs: number, usedPercent: number, mtimeMs: number): void {
  const dir = path.join(tmp, ...day.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const line = JSON.stringify({
    timestamp: new Date(timestampMs).toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      info: null,
      rate_limits: {
        plan_type: "pro",
        primary: { used_percent: usedPercent, window_minutes: 300, resets_at: NOW / 1000 + 600 },
        secondary: null,
      },
    },
  });
  fs.writeFileSync(file, `${line}\n`);
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

describe("readCodexUsage with resumed threads", () => {
  it("reads the newest-mtime rollout even when its day folder is older than the newest 3 day folders", () => {
    const freshTime = NOW - 60_000;
    const staleTime = NOW - 5 * 3600_000;

    // Resumed thread in an older day folder with the freshest mtime.
    writeRollout("2026/11/13", "resumed.jsonl", freshTime, 22, freshTime);

    // Three newer day folders with older files.
    writeRollout("2026/12/03", "old-1.jsonl", staleTime - 30_000, 81, staleTime - 30_000);
    writeRollout("2026/12/04", "old-2.jsonl", staleTime - 20_000, 82, staleTime - 20_000);
    writeRollout("2026/12/05", "old-3.jsonl", staleTime - 10_000, 83, staleTime - 10_000);

    const usage = readCodexUsage(tmp, NOW);
    expect(usage).toMatchObject({
      provider: "codex",
      plan: "pro",
      updatedAt: freshTime,
      stale: false,
      headroom: 78,
      note: null,
    });
    expect(usage.windows).toEqual([
      { name: "primary", usedPercent: 22, resetsAt: NOW + 600_000, windowMinutes: 300 },
    ]);
  });
});
