import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "./idleWorkerFixture.ts";
import { IdeaScheduler } from "../server/dispatch/ideaScheduler.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { freshCodexQuota, selectAccount } from "../server/codexWorkerAccounts/fresh.ts";
import type { AccountKey, AccountReport } from "../server/codexWorkerAccounts/accounts.ts";
import type { ProviderUsage } from "../shared/types.ts";

function usage(usedPercent: number): ProviderUsage {
  return { provider: "codex", updatedAt: Date.now(), plan: null, headroom: 100-usedPercent, stale: false,
    note: null, windows: [{ name: "primary", windowMinutes: 300, resetsAt: Date.now()+18000000, usedPercent }] };
}
function reading(accountKey: AccountKey, used: number): AccountReport {
  return { accountKey, status: "measured", source: "sessions", usage: usage(used) };
}
it("applies floors separately and balances equal readings against occupied accounts", () => {
  expect(selectAccount([reading("primary",92),reading("second",94)],[],Date.now())).toBeUndefined();
  const equal = [reading("primary",40),reading("second",40)];
  expect(selectAccount(equal, ["primary"], Date.now())?.key).toBe("second");
  expect(selectAccount(equal, ["second"], Date.now())?.key).toBe("primary");
  expect(selectAccount([{accountKey:"second",status:"signed-out"},reading("primary",50)],[],Date.now())?.key).toBe("primary");
});

const cleanup: (()=>void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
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
  const pool = new IdeaScheduler(db,w.registry,w.runtime,policy,freshCodexQuota(dir,reports,prepare));
  const queue = (key:string) => pool.local.submit(owner,key,{idea:w.idea.id,label:key,brief:"Check fixture",kind:"codex"},"individual");
  return { w, dir, db, ws, owner, reports, prepare, split, policy, pool, queue, drain:()=>pool.drain(ws) };
}
it.each(["primary","second"] as const)("binds the actual %s session before the only prompt",async key=>{
  const h = setup();
  if (key==="primary") h.reports.mockResolvedValue([reading("primary",10),reading("second",98)]);
  const a = h.queue("one");
  h.w.promptAgent.mockImplementation(async pane=>{
    const attempt = h.db.getAttempt(a.attemptId)!;
    expect(attempt.state).toBe("starting");
    expect(attempt.worker).toMatchObject({ session:"new-1",assignment:{ accountKey:key, pane, provider:"codex" } });
    const id = attempt.worker!.worker;
    expect(h.w.registry.codexWorkerAccount(id,"new-1")).toBe(key);
    expect(h.w.registry.codexWorkerAccount(id,"other")).toBeNull();
    expect(()=>h.w.registry.bindCodexWorker(id,"new-1",pane,key==="primary"?"second":"primary")).toThrow();
  });
  expect(await h.drain()).toBe(1);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.split.mock.calls[0]?.at(-1)).toEqual({ CODEX_HOME:join(h.dir,key==="primary"?".codex":".codex-second") });
  expect(h.w.startAgent.mock.calls[0]?.at(3)).toEqual(expect.arrayContaining(["resume","new-1"]));
});
it("keeps an unverified secondary launch occupied and sends no prompt",async()=>{
  const h = setup();
  h.queue("one");
  h.prepare.mockResolvedValue({id:"wrong",name:"empty"});
  await expect(h.drain()).rejects.toThrow(/verify/);
  expect(h.w.promptAgent).not.toHaveBeenCalled();
  expect(h.w.runtime.coordinator.reservations(h.ws)).toMatchObject([{accountKey:"second",status:"failed_occupied",sessionId:"wrong"}]);
  expect(await h.drain()).toBe(0);
  expect(h.w.startAgent).toHaveBeenCalledOnce();
});
it("rejects an account change before starting",async()=>{
  const h=setup();
  h.queue("one");
  h.policy.account.mockReturnValue("primary");
  await expect(h.drain()).rejects.toThrow();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
});
it("retires a verified secondary and retains its slot until a verified exit",async()=>{
  const h=setup();
  const a=h.queue("one");
  expect(await h.drain()).toBe(1);
  const row=h.w.occupants.get("p1")!;
  row.agent_status="done";
  await h.w.refresh();
  const worker=h.db.getAttempt(a.attemptId)!.worker!;
  const capture=h.pool.terminal(h.w.snapshot,h.ws,{kind:"finished",ref:"p1",agentId:worker.worker,idea:h.w.idea.id,label:"one",status:"done"});
  expect(capture?.accepts([row])).toBe(true);
  capture!.record("• AM-RESULT "+a.attemptId+" OK\n  report\n  AM-END\n›");
  await vi.waitFor(()=>expect(h.w.occupants.size).toBe(0));
  expect(h.w.resetPaneToShell).toHaveBeenCalledOnce();
  expect(h.db.getAttempt(a.attemptId)?.state).toBe("succeeded");
  expect(()=>h.pool.local.submit(h.owner,"again",{idea:h.w.idea.id,label:"again",brief:"follow",
    followUp:a.attemptId},"individual")).toThrow(/secondary/);
  await h.w.refresh();
  await h.w.runtime.localPool(h.ws);
  expect(h.w.runtime.coordinator.reservations(h.ws)).toHaveLength(1);
  Object.assign(h.w.herdr,{getPane:async()=>null});
  await h.w.runtime.localPool(h.ws);
  expect(h.w.runtime.coordinator.reservations(h.ws)).toHaveLength(0);
});

it("uses both accounts under one cap and rechecks queued demand without preparing excess sessions",async()=>{
  const h=setup(2);
  h.reports.mockResolvedValue([reading("primary",40),reading("second",40)]);
  const load=h.w.runtime.localPool.bind(h.w.runtime);
  vi.spyOn(h.w.runtime,"localPool").mockImplementation(async ws=>({...await load(ws),cwd:h.dir}));
  const jobs=["first","second","waiting"].map(h.queue);
  expect(await h.drain()).toBe(2);
  expect(jobs.map(job=>h.db.getAttempt(job.attemptId)?.worker?.assignment?.accountKey)).toEqual(["primary","second",undefined]);
  expect(h.prepare).toHaveBeenCalledTimes(2);
  expect(h.w.startAgent).toHaveBeenCalledTimes(2);
  expect(h.w.registry.secondaryWorkerPanes()).toEqual(["p2"]);
});

it("does not reassign an uncertain start, even with capacity on the other account",async()=>{
  const h=setup(2);
  const a=h.queue("one");
  h.w.promptAgent.mockRejectedValueOnce(Error("uncertain"));
  await expect(h.drain()).rejects.toThrow();
  h.reports.mockResolvedValue([reading("primary",10),reading("second",98)]);
  expect(await h.drain()).toBe(0);
  expect(h.db.getAttempt(a.attemptId)?.worker?.assignment?.accountKey).toBe("second");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("rejects a swapped terminal before starting Codex",async()=>{
  const h=setup();
  h.queue("one");
  let terminal=0;
  Object.assign(h.w.herdr,{getPane:async()=>({pane_id:"p1",agent:null,terminal_id:String(++terminal)})});
  await expect(h.drain()).rejects.toThrow(/fresh local/);
  expect(h.w.startAgent).not.toHaveBeenCalled();
});
