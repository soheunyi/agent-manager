// Subscription usage readers (server/usage.ts) and op:"health" passing usage through.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AGY_USAGE_MS, AgyUsageCache, USAGE_STALE_MS, authErrorOf, headroomOf, parseAgyUsage, readClaudeUsage, readCodexUsage, readUsage } from "../server/usage.ts";
import { authAlertText, authAlerts, authErrorIn, mergeAuth, noticeText, type PaneAuth } from "../server/health.ts";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import type { ProviderUsage, UsageWindow, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const NOW = 1_800_000_000_000;
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-"));
});

function tokenLine(ts: string, rl: unknown): string {
  return JSON.stringify({ timestamp: ts, type: "event_msg", payload: { type: "token_count", info: null, rate_limits: rl } });
}
function rollout(day: string, name: string, lines: string[], mtime: number): string {
  const dir = path.join(tmp, ...day.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, lines.join("\n") + "\n");
  fs.utimesSync(f, mtime / 1000, mtime / 1000);
  return f;
}
const iso = (ms: number) => new Date(ms).toISOString();

describe("readCodexUsage", () => {
  it("takes the last rate_limits line, converts seconds to ms, skips a null secondary", () => {
    const t = NOW - 60_000;
    rollout("2027/01/15", "a.jsonl", [
      tokenLine(iso(t - 5000), { plan_type: "pro", primary: { used_percent: 5, window_minutes: 10080, resets_at: 1_800_100_000 }, secondary: null }),
      "not json at all rate_limits",
      tokenLine(iso(t), { plan_type: "pro", primary: { used_percent: 18, window_minutes: 10080, resets_at: 1_800_100_000 }, secondary: null }),
    ], t);
    const u = readCodexUsage(tmp, NOW);
    expect(u).toMatchObject({ provider: "codex", plan: "pro", updatedAt: t, stale: false, headroom: 82, note: null });
    expect(u.windows).toEqual([{ name: "primary", usedPercent: 18, resetsAt: 1_800_100_000_000, windowMinutes: 10080 }]);
  });

  it("reads both windows when present", () => {
    rollout("2027/01/15", "a.jsonl", [
      tokenLine(iso(NOW), {
        plan_type: "plus",
        primary: { used_percent: 30, window_minutes: 300, resets_at: NOW / 1000 + 100 },
        secondary: { used_percent: 60, window_minutes: 10080, resets_at: NOW / 1000 + 1000 },
      }),
    ], NOW);
    const u = readCodexUsage(tmp, NOW);
    expect(u.windows.map((w) => w.name)).toEqual(["primary", "secondary"]);
    expect(u.headroom).toBe(40);
  });

  it("falls back to an older file when the newest has no rate_limits", () => {
    rollout("2027/01/14", "old.jsonl", [tokenLine(iso(NOW - 1000), { primary: { used_percent: 10, window_minutes: 10080, resets_at: NOW / 1000 + 50 }, secondary: null })], NOW - 1000);
    rollout("2027/01/15", "new.jsonl", [JSON.stringify({ type: "event_msg", payload: { type: "agent_message" } })], NOW);
    const u = readCodexUsage(tmp, NOW);
    expect(u.windows[0]?.usedPercent).toBe(10);
    expect(u.headroom).toBe(90);
  });

  it("fails open on a missing dir and on files without any reading", () => {
    expect(readCodexUsage(path.join(tmp, "nope"), NOW)).toMatchObject({ provider: "codex", windows: [], headroom: null });
    rollout("2027/01/15", "x.jsonl", ["{}"], NOW);
    const u = readCodexUsage(tmp, NOW);
    expect(u.windows).toEqual([]);
    expect(u.note).toMatch(/no rate_limits/);
  });

  it("is stale after 2 hours: headroom null", () => {
    const t = NOW - USAGE_STALE_MS - 1000;
    rollout("2027/01/15", "a.jsonl", [tokenLine(iso(t), { primary: { used_percent: 10, window_minutes: 300, resets_at: NOW / 1000 + 50 }, secondary: null })], t);
    const u = readCodexUsage(tmp, NOW);
    expect(u).toMatchObject({ stale: true, headroom: null, updatedAt: t });
  });
});

describe("readClaudeUsage", () => {
  const write = (obj: unknown) => {
    const f = path.join(tmp, "claude.json");
    fs.writeFileSync(f, JSON.stringify(obj));
    return f;
  };

  it("parses both windows", () => {
    const f = write({ updatedAt: NOW - 1000, rate_limits: { five_hour: { used_percentage: 40, resets_at: NOW / 1000 + 600 }, seven_day: { used_percentage: 20, resets_at: NOW / 1000 + 9000 } } });
    const u = readClaudeUsage(f, NOW);
    expect(u.windows).toEqual([
      { name: "five_hour", usedPercent: 40, resetsAt: NOW + 600_000, windowMinutes: 300 },
      { name: "seven_day", usedPercent: 20, resetsAt: NOW + 9_000_000, windowMinutes: 10080 },
    ]);
    expect(u).toMatchObject({ headroom: 60, stale: false });
  });

  it("accepts a missing window", () => {
    const f = write({ updatedAt: NOW, rate_limits: { seven_day: { used_percentage: 25, resets_at: NOW / 1000 + 10 } } });
    const u = readClaudeUsage(f, NOW);
    expect(u.windows.map((w) => w.name)).toEqual(["seven_day"]);
    expect(u.headroom).toBe(75);
  });

  it("handles a missing file, bad JSON and a stale reading", () => {
    expect(readClaudeUsage(path.join(tmp, "none.json"), NOW)).toMatchObject({ windows: [], headroom: null, updatedAt: null, note: expect.stringContaining("npm run skill:install") });
    const bad = path.join(tmp, "bad.json");
    fs.writeFileSync(bad, "{oops");
    expect(readClaudeUsage(bad, NOW)).toMatchObject({ windows: [], headroom: null, note: expect.stringContaining("unreadable") });
    const f = write({ updatedAt: NOW - USAGE_STALE_MS - 1, rate_limits: { five_hour: { used_percentage: 1, resets_at: NOW / 1000 + 10 } } });
    expect(readClaudeUsage(f, NOW)).toMatchObject({ stale: true, headroom: null });
  });
});

describe("headroomOf", () => {
  const w = (name: string, usedPercent: number, resetsAt: number | null): UsageWindow => ({ name, usedPercent, resetsAt, windowMinutes: null });
  it("ignores windows that have reset", () => {
    expect(headroomOf([w("a", 90, NOW - 1), w("b", 30, NOW + 1)], NOW)).toBe(70);
  });
  it("is 100 when all windows reset and null with no windows", () => {
    expect(headroomOf([w("a", 90, NOW - 1)], NOW)).toBe(100);
    expect(headroomOf([], NOW)).toBeNull();
  });
});

describe("readUsage", () => {
  it("returns claude, codex and agy without throwing", () => {
    const u = readUsage(NOW);
    expect(u.map((p) => p.provider)).toEqual(["claude", "codex", "agy"]);
    expect(u[2]).toMatchObject({ provider: "agy", headroom: null });
  });
});

describe('op:"health"', () => {
  it("returns usage from the context", () => {
    const reg = new Registry(":memory:");
    const o = herdrView("w1:p1", "claude", "s");
    const rows = reg.reconcile([o], 0, true);
    const wsRow = reg.createWorkstream("t", null, 0);
    reg.setCoordinator(wsRow.id, rows.get(o.key)!.id);
    const agents = [{ ...o, id: rows.get(o.key)!.id }];
    const wsv: WorkstreamView = { id: wsRow.id, name: "t", mainId: null, threadIds: [], coordinatorId: rows.get(o.key)!.id };
    const usage: ProviderUsage[] = [{ provider: "codex", plan: "pro", windows: [], updatedAt: 1, stale: false, headroom: 80, note: null }];
    const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => undefined, now: () => 0, workstreams: [wsv], usage };
    expect(ideaAction(ctx, { actor: "w1:p1", op: "health" })).toMatchObject({ workstream: { name: "t" }, usage });
    expect(ideaAction({ ...ctx, usage: undefined }, { actor: "w1:p1", op: "health" })).toMatchObject({ usage: [] });
  });
});

const AGY_JSON = JSON.stringify({
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8309699892997742, reset_time: "2026-12-08T15:49:34Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.9601134657859802, reset_time: "2026-12-04T08:17:05Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" },
            { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
});

describe("Antigravity usage", () => {
  it("parses groups, rounds percent, maps the 1970 reset to null", () => {
    const r = parseAgyUsage(AGY_JSON, NOW);
    expect(r.windows).toEqual([
      { name: "gemini:weekly", usedPercent: 17, resetsAt: Date.parse("2026-12-08T15:49:34Z"), windowMinutes: 10080 },
      { name: "gemini:five_hour", usedPercent: 4, resetsAt: Date.parse("2026-12-04T08:17:05Z"), windowMinutes: 300 },
      { name: "other:weekly", usedPercent: 50, resetsAt: null, windowMinutes: 10080 },
      { name: "other:five_hour", usedPercent: 0, resetsAt: null, windowMinutes: 300 },
    ]);
    expect(r.note).toBe("Claude/GPT models inside Antigravity have a separate pool: 50% left");
  });

  it("rejects output without groups", () => {
    expect(() => parseAgyUsage("{}", NOW)).toThrow();
  });

  it("caches, refreshes at most every 5 minutes, never runs twice at once, and uses the Gemini group for headroom", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-04T00:00:00Z") });
    try {
      let calls = 0;
      let release: (() => void) | null = null;
      const run = () => {
        calls++;
        return new Promise<string>((resolve) => {
          release = () => resolve(AGY_JSON);
        });
      };
      const cache = new AgyUsageCache(run, AGY_USAGE_MS);
      const t0 = Date.now();
      expect(cache.get(t0).note).toMatch(/not read yet/);
      cache.get(t0 + 1000); // run still in flight
      expect(calls).toBe(1);
      release!();
      await vi_wait(() => !cache.busy);
      const u = cache.get(t0 + 1000);
      expect(calls).toBe(1); // not due yet
      expect(u.windows).toHaveLength(4);
      expect(u.headroom).toBe(83); // Gemini only: the other group is at 50
      cache.get(t0 + AGY_USAGE_MS + 1);
      expect(calls).toBe(2);
      release!();
      await vi_wait(() => !cache.busy);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails open when the runner throws, and flags an auth failure", async () => {
    const cache = new AgyUsageCache(() => Promise.reject(new Error("spawn agy ENOENT")), 1000);
    cache.get(0);
    await vi_wait(() => !cache.busy);
    expect(cache.get(1)).toMatchObject({ windows: [], headroom: null, authError: null, note: expect.stringContaining("ENOENT") });
    const c2 = new AgyUsageCache(() => Promise.reject(new Error("exit 1\nError: not logged in")), 1000);
    c2.get(0);
    await vi_wait(() => !c2.busy);
    expect(c2.get(1).authError).toMatch(/^agy: .*not logged in/);
  });
});

async function vi_wait(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
}

describe("sign-in detection", () => {
  it("authErrorIn matches real errors", () => {
    expect(authErrorIn("working...\nError: 401 Unauthorized: token expired")).toMatch(/401/);
    expect(authErrorIn("You are not logged in. Run /login")).toMatch(/not logged in/);
    expect(authErrorIn("authentication failed")).not.toBeNull();
    expect(authErrorOf("codex", "ok\nPlease sign in again")).toBe("codex: Please sign in again");
  });
  it("authErrorIn ignores prompt lines and ordinary text", () => {
    expect(authErrorIn("> please log in to X and fetch the data")).toBeNull();
    expect(authErrorIn("› please log in to X")).toBeNull();
    expect(authErrorIn("edited auth.ts at line 401\nadded a login page")).toBeNull();
    expect(authErrorIn("")).toBeNull();
  });

  it("alerts once per provider and episode", () => {
    const u = (authError: string | null): ProviderUsage[] => [{ provider: "agy", plan: null, windows: [], updatedAt: null, stale: false, headroom: null, note: null, authError }];
    let r = authAlerts(new Set(), u("agy: not logged in"));
    expect(r.alerts).toEqual([{ provider: "agy", reason: "agy: not logged in" }]);
    r = authAlerts(r.alerted, u("agy: not logged in"));
    expect(r.alerts).toEqual([]);
    r = authAlerts(r.alerted, u(null)); // cleared
    expect(r.alerts).toEqual([]);
    r = authAlerts(r.alerted, u("agy: token expired")); // new episode
    expect(r.alerts).toHaveLength(1);
    expect(authAlertText("codex", "r")).toContain("`codex login`");
  });

  it("merges pane errors into usage and clears them on a later good reading", () => {
    const good = (at: number): ProviderUsage => ({ provider: "claude", plan: null, windows: [{ name: "five_hour", usedPercent: 1, resetsAt: null, windowMinutes: 300 }], updatedAt: at, stale: false, headroom: 99, note: null });
    const pane: PaneAuth = new Map([["claude", { reason: "401 Unauthorized", at: 1000 }]]);
    const a = mergeAuth([good(500)], pane);
    expect(a.usage[0]!.authError).toBe("claude: 401 Unauthorized");
    expect(a.pane.size).toBe(1);
    const b = mergeAuth([good(2000)], a.pane);
    expect(b.usage[0]!.authError ?? null).toBeNull();
    expect(b.pane.size).toBe(0);
  });

  it("adds the sign-in line to the coordinator notice", () => {
    const ev = { ref: "w1:p2", label: null, idea: null, kind: "stopped" as const, status: "gone" };
    const t = noticeText([ev], new Map(), new Map([["w1:p2", { provider: "agy", reason: "not logged in" }]]));
    expect(t).toContain("w1:p2 cannot sign in to agy: not logged in. Only the user can sign in; the Agent Manager has alerted the user. Do not start new workers on agy.");
  });
});
