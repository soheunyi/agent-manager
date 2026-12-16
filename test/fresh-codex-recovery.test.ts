import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "./idleWorkerFixture.ts";
import { IdeaScheduler } from "../server/dispatch/ideaScheduler.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { freshCodexQuota } from "../server/codexWorkerAccounts/fresh.ts";
import type { AccountKey, AccountReport } from "../server/codexWorkerAccounts/accounts.ts";
import { DispatchRuntime } from "../server/dispatch/runtime.ts";
import { USAGE_STALE_MS } from "../server/usage.ts";
import * as probes from "../server/codexWorkerAccounts/probe.ts";
import type { ProviderUsage } from "../shared/types.ts";

function usage(usedPercent: number): ProviderUsage {
  return { provider: "codex", updatedAt: Date.now(), plan: null, headroom: 100-usedPercent, stale: false,
    note: null, windows: [{ name: "primary", windowMinutes: 300, resetsAt: Date.now()+18000000, usedPercent }] };
}
function reading(accountKey: AccountKey, used: number): AccountReport {
  return { accountKey, status: "measured", source: "sessions", usage: usage(used) };
}
const cleanup: (()=>void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0)) fn(); });
function setup(cap = 1) {
  const w = fixture(cap);
  const ws = w.ws.id;
  const dir = mkdtempSync(join(tmpdir(),"quota-b-"));
  const owner = { workstream: ws, scope: ideaScope(w.idea.id), agent:"owner", generation:1 };
  const db = new ExecutionStore(join(dir,"jobs.db"), { deliveryTarget: () => owner, now: () => w.snapshot.generatedAt });
  cleanup.push(() => { db.close(); rmSync(dir,{ recursive:true, force:true }); });
  Object.assign(w.snapshot.workstreams![0]!, { coordinatorId:null, mainId:w.actor.id });
  w.snapshot.agents = [{ ...w.actor, projects:[dir] }];
  w.snapshot.health = (["registry","herdr"] as const).map(source => ({ source, ok:true, count:0, error:null }));
  w.snapshot.usage = [usage(95)];
  const reports = vi.fn(async () => [reading("primary",95),reading("second",22)]);
  let next = 0;
  const prepare = vi.fn(async () => ({ id:"new-"+(++next), name:"empty" }));
  let paneNumber=0;
  const split = vi.fn(async () => ({ pane_id:"p"+(++paneNumber), terminal_id:"terminal-"+paneNumber }));
  Object.assign(w.herdr, {splitTargetPane:split, getPane:async (pane:string)=>({
    pane_id:pane, terminal_id:"terminal-"+pane.slice(1), agent:w.occupants.get(pane)?.agent ?? null,
  })});
  const start = w.startAgent.getMockImplementation()!;
  w.startAgent.mockImplementation(async (pane,name,kind) => {
    await start(pane,name,kind);
    w.occupants.get(pane)!.agent_session = { value:"new-"+next, source:"herdr:codex" };
    w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
  });
  const policy = { machine:"local", enabled:()=>true, permits:()=>true, live:async()=>[...w.occupants.values()],
    account:vi.fn((agent:string,session:string)=>w.registry.codexWorkerAccount(agent,session)) };
  // Keep the project visible across simulated refreshes.
  const local = w.runtime.localPool.bind(w.runtime);
  vi.spyOn(w.runtime, "localPool").mockImplementation(async id => ({ ...await local(id), cwd: dir }));
  const pool = new IdeaScheduler(db,w.registry,w.runtime,policy,freshCodexQuota(dir,reports,prepare));
  const queue = (key:string) => pool.local.submit(owner,key,{idea:w.idea.id,label:key,brief:"Check fixture",kind:"codex"},"individual");
  return { w, dir, db, ws, owner, reports, prepare, split, policy, pool, queue, drain:()=>pool.drain(ws) };
}

it("renews expired quota and recovers sign-in without restarting or duplicating concurrent probes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-renew-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".codex-second"));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const probe = vi.spyOn(probes, "probeQuota")
    .mockResolvedValueOnce({ status: "signed-out" })
    .mockResolvedValueOnce({ status: "unknown" })
    .mockImplementation(async () => ({ status: "measured", usage: usage(20) }));
  const read = freshCodexQuota(dir);
  const check = async () => (await read([usage(95)], [])).usage[0]!;
  expect((await check()).authError).toBeTruthy();
  expect((await check()).authError).toBeTruthy();
  expect((await check()).headroom).toBe(80);
  expect((await check()).headroom).toBe(80);
  expect(probe).toHaveBeenCalledTimes(3);
  clock.mockReturnValue(now + USAGE_STALE_MS + 1);
  const readings = await Promise.all([check(), check()]);
  expect(readings.every(r => r.updatedAt === Date.now() && !r.authError)).toBe(true);
  expect(probe).toHaveBeenCalledTimes(4);
});

it("skips only the unverified attempt and keeps its reservation against the cap", async () => {
  const h = setup(2);
  const first = h.queue("first");
  h.prepare.mockResolvedValueOnce({ id: "wrong", name: "empty" });
  await expect(h.drain()).rejects.toThrow(/verify/);
  const second = h.queue("second");
  const third = h.queue("third");
  expect(await h.drain()).toBe(1);
  expect([first, second, third].map(a => h.db.getAttempt(a.attemptId)?.state))
    .toEqual(["queued", "running", "queued"]);
  expect(h.w.runtime.coordinator.reservations(h.ws)).toHaveLength(2);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.promptAgent.mock.calls[0]?.[0]).toBe("p2");
});

it.each([true, false])("waits for a project without blocking other providers (usage present: %s)", async measured => {
  const h = setup(2);
  const read = vi.mocked(h.w.runtime.localPool).getMockImplementation()!;
  vi.mocked(h.w.runtime.localPool).mockImplementation(async id => ({ ...await read(id), cwd: null }));
  h.w.snapshot.usage = measured ? [usage(10), { ...usage(10), provider: "claude" }] : [];
  const a = h.queue("codex");
  h.pool.local.submit(h.owner, "other", { idea: h.w.idea.id, label: "other", brief: "Check", kind: "claude" });
  expect(await h.drain()).toBe(1);
  expect(h.db.getAttempt(a.attemptId)?.state).toBe("queued");
  expect(h.w.startAgent.mock.calls[0]?.[2]).toBe("claude");
  expect(h.reports).not.toHaveBeenCalled();
  expect(h.prepare).not.toHaveBeenCalled();
});

it("releases pending load after thread preparation fails before creating a shell", async () => {
  const h = setup();
  h.reports.mockResolvedValue([reading("primary",20),reading("second",20)]);
  h.queue("first");
  h.prepare.mockRejectedValueOnce(Error("preparation failed"));
  await expect(h.drain()).rejects.toThrow("preparation failed");
  expect(h.split).not.toHaveBeenCalled();
  expect(h.w.runtime.coordinator.reservations(h.ws)).toHaveLength(0);
  // Renew the failed home's own reading before comparing equal loads again.
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
  h.reports.mockResolvedValue([reading("primary",20),reading("second",20)]);
  expect(await h.drain()).toBe(1);
  expect(h.split.mock.calls[0]?.at(-1)).toEqual({ CODEX_HOME: join(h.dir, ".codex") });
});

it.each([true, false])("requires a bare shell after retirement (exit failure: %s)", async failed => {
  const h = setup();
  const a = h.queue("one");
  await h.drain();
  const { worker, session } = h.db.getAttempt(a.attemptId)!.worker!;
  const row = h.w.occupants.get("p1")!;
  row.agent_status = "done";
  await h.w.refresh();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  if (failed) h.w.resetPaneToShell.mockRejectedValueOnce(Error("unconfirmed"));
  const capture = h.pool.terminal(h.w.snapshot, h.ws, {
    kind: "finished", ref: "p1", agentId: worker, idea: h.w.idea.id, label: "one", status: "done",
  });
  capture!.record("• AM-RESULT " + a.attemptId + " OK\n  report\n  AM-END\n›");
  if (failed) await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
  else await vi.waitFor(() => expect(h.w.occupants.size).toBe(0));
  await h.w.refresh();
  let program = "vim";
  Object.assign(h.w.herdr, { getPaneProcessInfo: async (pane: string) => ({
    pane_id: pane, foreground_processes: [{ pid: 101, name: program }],
  }) });
  const held = async () => {
    await h.w.runtime.localPool(h.ws);
    return h.w.runtime.coordinator.reservations(h.ws).length;
  };
  expect(await held()).toBe(1);
  program = "zsh";
  expect(await held()).toBe(failed ? 1 : 0);
  const runtime = new DispatchRuntime({ registry: h.w.registry, herdr: h.w.herdr,
    getSnapshot: () => h.w.snapshot, refresh: h.w.refresh, scheduleRefresh: vi.fn(), alertMain: async () => {} });
  const executor = runtime.coordinator.executor;
  await expect(executor.verifyOccupant!({ paneId: "p1", workstreamId: h.ws, mode: "restart",
    expectedKind: "claude", expectedModel: null })).rejects.toMatchObject({ code: "secondary_occupied" });
  expect(() => executor.verifyRestore!({ agentId: worker, sessionId: session, kind: "codex" }, h.w.idea.id))
    .toThrow(/Secondary workers/);
});
