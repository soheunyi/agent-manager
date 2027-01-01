import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./idleWorkerFixture.ts";
import { IdeaScheduler } from "../server/dispatch/ideaScheduler.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { forwardResults } from "../server/resultRouting.ts";

const clean: Array<() => void> = [];
afterEach(() => { for (const fn of clean.splice(0)) fn(); });
function setup(cap = 1) {
  const w = fixture(cap);
  const dir = mkdtempSync(join(tmpdir(), "dispatch-"));
  const ws = w.ws.id;
  w.snapshot.workstreams![0]!.coordinatorId = null;
  w.snapshot.health = [{ source: "herdr", ok: true, count: 0, error: null },
    { source: "registry", ok: true, count: 0, error: null }];
  w.snapshot.ideas = [{ id: w.idea.id, name: "job", workstreamId: ws } as NonNullable<typeof w.snapshot.ideas>[number]];
  const owner = { workstream: ws, agent: "owner", generation: 1, scope: ideaScope(w.idea.id) };
  const live = vi.fn(async () => [...w.occupants.values()]);
  const enabled = vi.fn(() => true);
  const access = { retireCompleted: true, machine: "local", enabled, permits: () => true, account: vi.fn((): "primary" | "second" | null => null), live };
  const open = () => new ExecutionStore(join(dir, "jobs.db"), { deliveryTarget: () => owner, now: () => w.snapshot.generatedAt });
  let db = open();
  clean.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const scheduler = () => new IdeaScheduler(db, w.registry, w.runtime, access);
  let pool = scheduler();
  const queue = (key: string, quiet = false) => pool.local.submit(owner, key,
    { idea: w.idea.id, label: key, brief: "Check fixture", kind: "claude" }, quiet ? "record-only" : "individual");
  const send = vi.fn(async () => true);
  const errors = vi.fn();
  const reads = vi.fn(async (pane: string) => w.history.get(pane) ?? "");
  const blocked = vi.fn(async () => {});
  const dispatch = vi.fn<ConstructorParameters<typeof WorkerLifecycle>[0]["dispatch"]>(async (s, id, events, now, replies) => {
    await w.runtime.onWorkerTurnEvents(s, id, events, now, replies);
    await Promise.all([pool.drain(ws), forwardResults(db, ws, { current: () => owner, send })]);
  });
  const lifecycle = () => new WorkerLifecycle({
    current: () => w.snapshot, list: live, read: reads, error: errors, blocked, dispatch,
    publish: async () => {}, terminal: (s, id, event) => pool.terminal(s, id, event),
  });
  let events = lifecycle();
  async function poll() {
    w.advance(4100);
    await w.refresh();
    events.observe(w.snapshot, w.snapshot.generatedAt, [...w.occupants.values()]);
  }
  function finish(id: string, pane = "p1") {
    w.occupants.get(pane)!.agent_status = "done";
    w.history.set(pane, "⏺ AM-RESULT " + id + " OK\nreport\nAM-END\n❯");
  }
  return { w, ws, access, owner, pool, queue, cancel: (id: string) => pool.local.cancel(owner,id), live, enabled, drain: () => pool.drain(ws), poll, finish, send, blocked,
    errors, reads, dispatch, get: (id: string) => db.getAttempt(id)!, pending: () => db.pendingReceipts() };
}

it("returns only the completed slot when full and drains after refresh", async () => {
  const h = setup(2);
  const first = h.queue("first", true);
  h.queue("two");
  const third = h.queue("three");
  const run = h.drain();
  expect(h.drain()).toBe(run);
  expect(await run).toBe(2);
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
  expect(h.get(third.attemptId).state).toBe("queued");
  await h.poll();
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(first.attemptId).state).toBe("succeeded"));
  expect(h.get(third.attemptId).state).toBe("queued");
  expect(h.w.resetPaneToShell).toHaveBeenCalledExactlyOnceWith("p1",expect.objectContaining({
    gracefulOnly:true, expectedSessionId:h.get(first.attemptId).worker!.session,
  }));
  expect(h.w.occupants.has("p1")).toBe(false);
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(third.attemptId).state).toBe("running"));
  expect(h.get(first.attemptId).result?.result).toBe("report");
  expect(h.send).not.toHaveBeenCalled();
  expect(h.errors).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(3);
});

it.each(["draft","follow","reassigned","changed","inbox","late"])("protects a finished slot under pressure (%s)", async scenario => {
  const h=setup();
  const a=h.queue("one");
  await h.drain();
  await h.poll();
  h.finish(a.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(a.attemptId).state).toBe("succeeded"));
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  const b=h.queue("fresh");
  if (scenario==="inbox") {
    const verify=h.w.runtime.verifyLocalInput.bind(h.w.runtime);
    const id=h.get(a.attemptId).worker!.worker;
    vi.spyOn(h.w.runtime,"verifyLocalInput").mockImplementationOnce(async (pane,row)=>{
      await verify(pane,row);
      h.w.registry.logMessage({from_agent_id:null,to_agent_id:id,text:"pending",sent_at:Date.now(),via:"am",outcome:"queued",error:null});
    });
    expect(await h.drain()).toBe(0);
    expect(h.w.registry.inbox(id)).toHaveLength(1);
    expect(h.w.occupants.has("p1")).toBe(true);
    return;
  }
  if (scenario==="late") {
    expect(await h.drain()).toBe(0);
    expect(h.w.occupants.has("p1")).toBe(false);
    await h.w.refresh();
    h.cancel(b.attemptId);
    const late=h.pool.local.submit(h.owner,"late",{idea:h.w.idea.id,label:"one",brief:"Continue",kind:"claude",followUp:a.attemptId});
    await expect(h.drain()).rejects.toThrow("original worker binding unavailable");
    expect(h.get(late.attemptId).state).toBe("queued");
    expect(h.get(a.attemptId).result?.result).toBe("report");
    expect(h.w.promptAgent).toHaveBeenCalledTimes(1);
    return;
  }
  if (scenario==="draft") h.w.screens.set("p1","──────\n❯ unsent text\n──────");
  if (scenario==="changed") h.w.occupants.get("p1")!.agent_session={value:"other"};
  if (scenario==="reassigned") h.w.registry.markDispatched(h.get(a.attemptId).worker!.worker,h.ws,"one","new",1234);
  if (scenario==="follow") h.pool.local.submit(h.owner,"again",{idea:h.w.idea.id,label:"one",brief:"Continue",kind:"claude",followUp:a.attemptId});
  expect(await h.drain()).toBe(scenario==="follow"?1:0);
  expect(h.get(b.attemptId).state).toBe("queued");
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(scenario==="follow"?2:1);
});

it.each(["match","wrong","missing"])("binds AGY to the prepared session before input (%s)",async mode=>{
  const h=setup();
  const prepareAgy=vi.fn(async()=>{
    if (mode==="missing") throw Error("offline");
    return mode==="match"?"session-101":"other";
  });
  const load=h.w.runtime.localPool.bind(h.w.runtime);
  vi.spyOn(h.w.runtime,"localPool").mockImplementation(async ws=>({...await load(ws),prepareAgy}));
  const task=h.pool.local.submit(h.owner,"check",{idea:h.w.idea.id,label:"check",brief:"Test",kind:"agy"});
  if(mode==="wrong") await expect(h.drain()).rejects.toThrow("could not verify");
  else expect(await h.drain()).toBe(mode==="match"?1:0);
  expect(prepareAgy).toHaveBeenCalledOnce();
  expect(h.w.startAgent).toHaveBeenCalledTimes(mode==="missing"?0:1);
  if(mode==="match") expect(h.w.startAgent).toHaveBeenCalledWith("p1",expect.anything(),"agy",
    expect.arrayContaining(["--conversation","session-101"]),undefined);
  expect(h.w.promptAgent).toHaveBeenCalledTimes(mode==="match"?1:0);
  expect(h.get(task.attemptId).state).toBe(mode==="match"?"running":"queued");
});

import * as agyReports from "../server/dispatch/agySession.ts";
import * as codexReports from "../server/codexWorkerAccounts/probe.ts";
import { completedLegacyReview } from "../server/localTrialCore.ts";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

it.each(["agy","codex"] as const)("captures a wrapped %s report only across stable completion reads",async provider=>{
  for(const mode of ["wrapped","empty","changed"]){
    const changed=mode==="changed";
    const h=setup(), w=h.w;
    vi.spyOn(w.runtime,"workstreamCwd").mockReturnValue("/fixture");
    w.snapshot.usage![0]!.provider=provider;
    if(provider==="codex"){
      h.access.account.mockReturnValue("primary");
      const start=w.startAgent.getMockImplementation()!;
      w.startAgent.mockImplementation(async(pane,name,kind)=>{
        await start(pane,name,kind);
        const row=w.occupants.get(pane)!;
        row.agent_session={...row.agent_session!,source:"herdr:codex"};
        w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
      });
    } else {
      const load=w.runtime.localPool.bind(w.runtime);
      vi.spyOn(w.runtime,"localPool").mockImplementation(async ws=>({...await load(ws),prepareAgy:async()=>"session-101"}));
    }
    const job=h.pool.local.submit(h.owner,"one",{idea:w.idea.id,label:"one",brief:"Check",kind:provider});
    expect(await h.drain()).toBe(1);
    await h.poll();
    const load=async()=>{
      if(changed) w.occupants.set("p1",{...w.occupants.get("p1")!,completion_seq:9876});
      return {status:"succeeded",result:"native"} as const;
    };
    const native=provider==="agy"?vi.spyOn(agyReports,"loadAgyReport").mockImplementation(load):
      vi.spyOn(codexReports,"loadCodexReport").mockImplementation(load);
    try {
      h.finish(job.attemptId);
      w.history.set("p1",mode==="empty"?"":"AM-RESULT\n  "+job.attemptId+" OK\n  wrapped\n  AM-END");
      await h.poll();
      await h.poll();
      await vi.waitFor(()=>expect(h.get(job.attemptId).state).toBe(changed?"unknown":"succeeded"));
      expect(native).toHaveBeenCalledOnce();
      expect(h.get(job.attemptId).result?.result).toBe(changed?undefined:"native");
    } finally { native.mockRestore(); }
  }
});

it("returns a reviewer only with the matching completed ticket and reviewer ID",async()=>{
  const h=setup(), w=h.w;
  const root=mkdtempSync(join(tmpdir(),"review-receipt-"));
  const dir=join(root,".config","agent-manager","reviews");
  mkdirSync(dir,{recursive:true});
  const db=new DatabaseSync(join(dir,"pr-review.db"));
  vi.stubEnv("HOME",root);
  try {
    const label="review-pr-17-1234567890abcdef";
    await w.idleWorkers(1);
    const id=w.registry.dispatchedWorkers(h.ws)[0]!.agent_id;
    w.registry.markDispatched(id,h.ws,label,"review",1234);
    Object.assign(h.access,{reviewed:completedLegacyReview});
    db.exec("create table heads(pr,sha,ticket,state);create table reviewers(pr,agent);create table reviews(pr,sha,result);insert into heads values(17,'head','1234567890abcdef','running');insert into reviews values(17,'head','clean')");
    db.prepare("insert into reviewers values(17,?)").run(id);
    h.queue("waiting");
    expect(await h.drain()).toBe(0);
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
    db.exec("update heads set state='done'");
    db.exec("insert into heads values(17,'head','1234567890abcdef.17','done')");
    expect(completedLegacyReview(id,"review-pr-group-1234567890abcdef")).toBe(false);
    expect(completedLegacyReview("other",label)).toBe(false);
    expect(completedLegacyReview(id,label.replace("abcdef","bbbbbb"))).toBe(false);
    expect(completedLegacyReview(id,label)).toBe(true);
    expect(await h.drain()).toBe(0);
    expect(w.resetPaneToShell).toHaveBeenCalledOnce();
  } finally { db.close();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true}); }
});

it.each([true,false])("protects a warm continuation ahead of same-label fresh work (hidden reservation %s)",async hidden=>{
  const h=setup(2);
  const first=h.queue("one");
  await h.drain();
  await h.poll();
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(first.attemptId).state).toBe("succeeded"));
  const request={idea:h.w.idea.id,label:"one",brief:"Check",kind:"claude"} as const;
  const fresh=h.pool.local.submit(h.owner,"fresh",request);
  const next=h.pool.local.submit(h.owner,"next",{...request,followUp:first.attemptId});
  if (hidden) {
    const c=h.w.runtime.coordinator;
    const reconcile=c.reconcile.bind(c);
    vi.spyOn(c,"reconcile").mockImplementation((ws,slots)=>[
      ...reconcile(ws,slots),
      {pane:"not-visible",kind:"claude",state:"unknown",dispatchStarted:true,idleSince:null,turnEnded:false},
    ]);
  }
  expect(await h.drain()).toBe(hidden?1:2);
  if (hidden) expect(h.get(fresh.attemptId).state).toBe("queued");
  else expect(h.get(fresh.attemptId).worker?.assignment?.pane).toBe("p2");
  expect(h.get(next.attemptId).worker?.assignment?.pane).toBe("p1");
});

it("never exits a completed primary Codex slot under pressure, including title-only identity",async()=>{
    const h=setup(), w=h.w;
    vi.spyOn(w.runtime,"workstreamCwd").mockReturnValue("/fixture");
    w.snapshot.usage![0]!.provider="codex";

    h.access.account.mockReturnValue("primary");
    const start=w.startAgent.getMockImplementation()!;
    w.startAgent.mockImplementation(async(pane,name,kind)=>{
      await start(pane,name,kind);
      const row=w.occupants.get(pane)!;
      row.agent_session={...row.agent_session!,source:"herdr:codex"};
      w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
    });

    const job=h.pool.local.submit(h.owner,"one",{idea:w.idea.id,label:"one",brief:"Check",kind:"codex"});
    expect(await h.drain()).toBe(1);
    await h.poll();
    h.finish(job.attemptId); w.history.set("p1","• AM-RESULT "+job.attemptId+" OK\n  done\n  AM-END\n›");
    await h.poll();
    await h.poll();
    await vi.waitFor(()=>expect(h.get(job.attemptId).state).toBe("succeeded"));
    w.snapshot.usage![0]!.provider="claude";
    const queued=h.queue("fresh");
    expect(await h.drain()).toBe(0);
    const row=w.occupants.get("p1")!;
    row.terminal_title_stripped="worker-one";
    row.agent_session=null;
    expect(await h.drain()).toBe(0);
    expect(h.get(queued.attemptId).state).toBe("queued");
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
});
