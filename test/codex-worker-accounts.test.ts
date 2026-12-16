import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkerAccounts, readAccountUsage, type AccountKey, type Candidate, type Selection } from "../server/codexWorkerAccounts/accounts.ts";
import { USAGE_STALE_MS } from "../server/usage.ts";

const now = Date.UTC(2026, 11, 16);
function candidate(accountKey: AccountKey, usedPercent = 50, active = 0): Candidate {
  return { accountKey, active, usage: {
    provider: "codex", plan: null, updatedAt: now, stale: false, headroom: 100 - usedPercent, note: null,
    windows: [{ name: "primary", usedPercent, resetsAt: now + 300 * 60000, windowMinutes: 300 }],
  }};
}
function fresh(...candidates: Candidate[]): Selection {
  return { enabled: true, scope: "fresh-local-background", now, candidates };
}

describe("local Codex worker accounts", () => {
  it("reads each home separately without leaking paths or cross-filling missing data", () => {
    const home = mkdtempSync(join(tmpdir(), "worker-accounts-"));
    try {
      for (const [name, percent] of [[".codex", 95], [".codex-second", 10]] as const) {
        const dir = join(home, name, "sessions/2026/12/16");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "rollout.jsonl"), JSON.stringify({ timestamp: new Date(now).toISOString(),
          payload: { rate_limits: { primary: { used_percent: percent, window_minutes: 300 } } } }));
      }
      expect(readAccountUsage(home, "primary", now).headroom).toBe(5);
      expect(readAccountUsage(home, "second", now).headroom).toBe(90);
      const absent = readAccountUsage(join(home, "empty"), "second", now);
      expect(absent.headroom).toBeNull();
      expect(JSON.stringify(absent)).not.toContain(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps disabled and non-fresh paths outside selection", () => {
    const pool = new WorkerAccounts();
    const request = fresh(candidate("primary", 99), candidate("second"));
    expect(pool.reserve({ ...request, enabled: false })).toBeUndefined();
    expect(pool.reserve({ ...request, scope: "other" })).toBeUndefined();
    expect(pool.preview(request)?.accountKey).toBe("second");
  });

  it("offers a single measured quota and independently recovers from auth failure", () => {
    const pool = new WorkerAccounts();
    const a = candidate("primary", 65);
    const b = candidate("second", 20);
    const request = fresh(a, b);
    expect(pool.preview(request)?.usage).toEqual(b.usage);
    b.usage.authError = "expired";
    expect(pool.preview(request)).toBe(a);
    a.usage.authError = "expired";
    expect(pool.preview(request)).toBeNull();
    b.usage.authError = null;
    expect(pool.preview(request)).toBe(b);
  });

  it("checks every live window, the exact floor, and freshness again at reservation", () => {
    const pool = new WorkerAccounts();
    const a = candidate("primary", 90);
    const b = candidate("second", 5);
    b.usage.windows.push({ name: "secondary", usedPercent: 91, resetsAt: null, windowMinutes: 10080 });
    const request = fresh(a, b);
    expect(pool.preview(request)).toBe(a);
    expect(pool.reserve({ ...request, now: now + USAGE_STALE_MS + 1 })).toBeNull();
    a.usage.stale = true;
    expect(pool.reserve(request)).toBeNull();
  });

  it("balances equal scores across active and in-flight launches, releasing once", () => {
    const pool = new WorkerAccounts();
    const request = fresh(candidate("second"), candidate("primary"));
    const first = pool.reserve(request)!;
    const next = pool.reserve(request)!;
    expect([first.accountKey, next.accountKey]).toEqual(["primary", "second"]);
    next.release();
    next.release();
    expect(pool.preview(request)?.accountKey).toBe("second");
    first.release();
    expect(pool.preview(request)?.accountKey).toBe("primary");
    expect(pool.preview(fresh(candidate("primary", 50, 1), candidate("second")))?.accountKey).toBe("second");
  });

  it("allows only one verified first-use probe per account, never assumes success", async () => {
    const pool = new WorkerAccounts();
    const probe = vi.fn(async () => candidate("second").usage);
    expect(await pool.firstReading("second", false, probe)).toBeNull();
    const results = await Promise.all([pool.firstReading("second", true, probe), pool.firstReading("second", true, probe)]);
    expect(results).toEqual([candidate("second").usage, null]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await pool.firstReading("primary", true, async () => { throw Error(); })).toBeNull();
    expect(await pool.firstReading("primary", true, probe)).toBeNull();
  });
});
