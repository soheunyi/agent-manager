import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readCodexUsage, USAGE_STALE_MS } from "../server/usage.ts";

const NOW = Date.UTC(2026, 11, 10, 20);
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-usage-event-time-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function rollout(name: string, mtime: number, eventAt: number | null, usedPercent: number | null): void {
  const day = path.join(dir, "2026", "12", "10");
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, name + ".jsonl");
  const event = {
    timestamp: eventAt === null ? undefined : new Date(eventAt).toISOString(),
    payload: {
      rate_limits: {
        primary: usedPercent === null ? null : {
          used_percent: usedPercent,
          window_minutes: 10080,
          resets_at: NOW / 1000 + 3600,
        },
        secondary: null,
      },
    },
  };
  fs.writeFileSync(file, JSON.stringify(event) + "\n");
  fs.utimesSync(file, mtime / 1000, mtime / 1000);
}

it("uses the fresher quota event when an old quota log has a newer mtime", () => {
  const fresh = NOW - 60_000;
  rollout("fresh", NOW - 1000, fresh, 79);
  rollout("resumed", NOW, NOW - USAGE_STALE_MS - 1000, 7);

  expect(readCodexUsage(dir, NOW)).toMatchObject({
    updatedAt: fresh, stale: false, headroom: 21,
  });
});

it("uses mtime for an undated event only when there is no dated reading", () => {
  rollout("undated", NOW, null, 7);
  expect(readCodexUsage(dir, NOW)).toMatchObject({ updatedAt: NOW, headroom: 93 });

  const dated = NOW - 60_000;
  rollout("dated", NOW - 1000, dated, 79);
  expect(readCodexUsage(dir, NOW)).toMatchObject({ updatedAt: dated, headroom: 21 });
});

it("does not reuse earlier quota windows when the newest event reports no windows", () => {
  rollout("old", NOW, NOW - 60_000, 7);
  rollout("empty", NOW - 1000, NOW - 1000, null);

  expect(readCodexUsage(dir, NOW)).toMatchObject({
    updatedAt: NOW - 1000, windows: [], headroom: null, note: "Codex reported no rate-limit window",
  });
});
