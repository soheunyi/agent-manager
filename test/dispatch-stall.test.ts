import { afterEach, expect, it, vi } from "vitest";
import { localIdeaService } from "../server/localIdeaService.ts";
import { initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { view } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const w = fixture(1);
  const { registry, runtime, snapshot } = w;
  const ws = w.ws.id;
  const db = registry.getDatabase();
  initializeMapReceipts(db);
  initializeIdeaPins(db);
  const main = view({ key:"codex-app:main", kind:"codex", source:"codex-app" });
  registry.addThread(ws,registry.reconcile([main],9,true).get(main.key)!.id,9);
  const app = view({ key:"codex-app:first", kind:"codex", source:"codex-app" });
  const agent = registry.reconcile([app],10,true).get(app.key)!.id;
  registry.setAgentIdea(agent,w.idea.id,"user",10);
  const profile = { instance:"fixture", enabledLocal:(id:string)=>id===ws, primary:(id:string)=>id==="first" };
  pinIdeaOwner(db,profile,{workstream:ws,idea:w.idea.id,threadId:"first",agent});
  const alert = vi.fn(async () => {});
  const issue = vi.fn();
  const service = localIdeaService({ registry,runtime,profile,phase:"active",workstream:ws,
    path:":memory:",machine:"local",live:async()=>[],account:()=>null,alert,issue });
  snapshot.health = (["herdr","registry"] as const).map(source=>({source,ok:true,count:1,error:null}));
  service.recover(snapshot, {} as WorkerLifecycle);
  const owner = service.owners.target(ws,"idea:"+w.idea.id)!;
  const attempt = service.scheduler.local.submit(owner,"job",{idea:w.idea.id,label:"job",brief:"check fixture"});
  const id = attempt.attemptId;
  let now = 0;
  vi.spyOn(performance,"now").mockImplementation(()=>now);
  const drain = vi.spyOn(service.scheduler,"drain").mockResolvedValue(0);
  async function poll(at:number, reject=false) {
    now = at;
    if (reject) drain.mockRejectedValueOnce(Error("inventory unavailable"));
    service.pump();
    await service.settle();
  }
  function start() {
    expect(service.store.beginStart({attemptId:id,worker:{worker:"worker",session:"s"},
      placement:{provider:"claude",machine:"local",pane:"p1",accountKey:null}}).kind).toBe("started");
  }
  return {service,alert,issue,poll,start,id,ws,runtime,drain};
}

it.each([[6000,15000],[7000,42000]])("ignores transient rejection at %i before pickup at %i",async (at,pickup)=>{
  const h=setup();
  try {
    await h.poll(at,true);
    expect(h.issue).toHaveBeenCalledWith("scheduler-error");
    await h.poll(pickup-1,true);
    h.start();
    await h.poll(65000);
    expect(h.alert).not.toHaveBeenCalled();
    expect(h.drain).toHaveBeenCalledTimes(3);
  } finally {await h.service.close();}
});

it("requires renewed evidence and resets after a healthy capacity wait",async()=>{
  const h=setup();
  try {
    await h.poll(0,true);
    await h.poll(60000);
    await h.poll(120000,true);
    await h.poll(164999,true);
    expect(h.alert).not.toHaveBeenCalled();
    await h.poll(165000,true);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith({kind:"worker-unavailable",id:h.id});
  } finally {await h.service.close();}
});

it("rechecks missing admission and still reports uncertain execution immediately",async()=>{
  const h=setup();
  try {
    const queued=vi.spyOn(h.service.scheduler.local,"queued").mockReturnValue(null);
    await h.poll(0);
    expect(h.alert).not.toHaveBeenCalled();
    await h.poll(60000);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith({kind:"worker-unavailable",id:h.id});
    queued.mockRestore();
    h.start();
    h.service.store.markUnknown({attemptId:h.id,reason:"lost receipt"});
    await h.poll(60001,true);
    expect(h.alert).toHaveBeenLastCalledWith({kind:"uncertain-execution",id:h.id});
  } finally {await h.service.close();}
});

it("alerts on a partial launch without a grace period",async()=>{
  const h=setup();
  try {
    vi.spyOn(h.runtime.coordinator,"reservations").mockReturnValue([{
      attemptId:h.id,workstreamId:h.ws,pane:"p1",status:"failed_occupied",kind:"claude",
      label:"job",model:null,launchArgs:[],idea:"fixture",agentId:null,sessionId:null,reservedAt:0,
      isNewSlot:true,observedInSnapshot:false,observedWorking:false,baseline:null,
    }]);
    await h.poll(0,true);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith({kind:"worker-unavailable",id:h.id});
  } finally {await h.service.close();}
});

it("counts a shared rejected drain once even if two pumps observe it",async()=>{
  const h=setup();
  try {
    await h.poll(0,true);
    const shared=Promise.reject<number>(Error("one rejected drain"));
    h.drain.mockReturnValue(shared);
    const first=h.poll(60000);
    const second=h.poll(60001);
    await Promise.all([first,second]);
    expect(h.issue).toHaveBeenCalledTimes(2);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith({kind:"worker-unavailable",id:h.id});
  } finally {await h.service.close();}
});
