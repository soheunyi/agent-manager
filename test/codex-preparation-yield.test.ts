import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "./idleWorkerFixture.ts";
import { IdeaScheduler } from "../server/dispatch/ideaScheduler.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { freshCodexQuota } from "../server/codexWorkerAccounts/fresh.ts";
import type { AccountKey, AccountReport } from "../server/codexWorkerAccounts/accounts.ts";
import type { ProviderUsage } from "../shared/types.ts";

function usage(updatedAt: number): ProviderUsage {
  return { provider: "codex", updatedAt, plan: null, headroom: 80, stale: false, note: null,
    windows: [{ name: "primary", windowMinutes: 300, resetsAt: null, usedPercent: 20 }] };
}
function measured(accountKey: AccountKey, updatedAt: number): AccountReport {
  return { accountKey, status: "measured", source: "sessions", usage: usage(updatedAt) };
}
const cleanup: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0)) fn(); });

it("a persistent Codex preparation failure leaves the head queued and lets Claude start", async () => {
  const w = fixture(2);
  const root = mkdtempSync(join(tmpdir(), "prepare-yield-"));
  const ws = w.ws.id;
  const owner = { workstream: ws, scope: ideaScope(w.idea.id), agent: "owner", generation: 1 };
  const db = new ExecutionStore(join(root, "jobs.db"), { deliveryTarget: () => owner, now: () => w.snapshot.generatedAt });
  cleanup.push(() => { db.close(); rmSync(root, {recursive:true, force:true}); });
  w.snapshot.workstreams![0]!.coordinatorId = null;
  w.snapshot.health = (["registry","herdr"] as const).map(source => ({ source, ok:true, count:0, error:null }));
  const now = Date.now();
  w.snapshot.usage = [usage(now), { ...usage(now), provider:"claude" }];
  const load = w.runtime.localPool.bind(w.runtime);
  vi.spyOn(w.runtime, "localPool").mockImplementation(async id => ({ ...await load(id), cwd: root }));
  const prepare = vi.fn(async () => { throw Error("cannot prepare"); });
  const inventory = async (): Promise<AccountReport[]> => [
    { accountKey: "primary", status: "unknown" }, measured("second", now),
  ];
  const scheduler = new IdeaScheduler(db, w.registry, w.runtime, {
    machine:"local", enabled:()=>true, permits:()=>true, live:async()=>[...w.occupants.values()],
    account:(agent,session)=>w.registry.codexWorkerAccount(agent,session),
  }, freshCodexQuota(root, inventory, prepare));
  const queue = (kind: "codex" | "claude") => scheduler.local.submit(owner, kind,
    { idea:w.idea.id, label:kind, brief:"Synthetic job", kind });
  const first = queue("codex");
  const next = queue("claude");
  expect(await scheduler.drain(ws)).toBe(1);
  const clock = vi.spyOn(Date, "now");
  for (let poll = 1; poll <= 3; poll++) {
    clock.mockReturnValue(now + poll * 5000);
    w.snapshot.usage = w.snapshot.usage.map(u => ({ ...u }));
    expect(await scheduler.drain(ws)).toBe(0);
  }
  expect(prepare).toHaveBeenCalledOnce();
  expect(w.startAgent).toHaveBeenCalledOnce();
  expect(w.startAgent.mock.calls[0]?.[2]).toBe("claude");
  expect(w.promptAgent).toHaveBeenCalledOnce();
  expect(db.getAttempt(first.attemptId)?.state).toBe("queued");
  expect(db.getAttempt(next.attemptId)?.state).toBe("running");
});

it.each(["primary", "second"] as const)("only a strictly newer %s sample clears its failure", async key => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const other = key === "primary" ? "second" : "primary";
  let stamp = now - 100;
  const reports = async () => [measured(key, stamp), measured(other, Date.now())];
  const prepare = vi.fn(async () => ({id:"verified",name:"empty"})).mockRejectedValueOnce(Error("unavailable"));
  const read = freshCodexQuota("/synthetic", reports, prepare);
  async function start() {
    const q = await read([usage(Date.now())], [other]);
    try { return await q.launch("/synthetic", null); }
    finally { q.release(); }
  }
  await expect(start()).rejects.toThrow("unavailable");
  clock.mockReturnValue(now + 5000);
  for (stamp of [now - 100, now - 1, now]) {
    expect((await start()).key).toBe(other);
  }
  stamp = now + 1;
  expect((await start()).key).toBe(key);
});
