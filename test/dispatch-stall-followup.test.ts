import { expect, it, vi } from "vitest";
import { initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { localIdeaService } from "../server/localIdeaService.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { view } from "./helpers.ts";
import { fixture } from "./idleWorkerFixture.ts";

it("keeps a missing worker's follow-up stalled while another job starts", async () => {
  const w = fixture(2);
  const { registry, runtime, snapshot } = w;
  const ws = w.ws.id;
  const idea = w.idea.id;
  snapshot.workstreams![0]!.coordinatorId = null;
  snapshot.ideas = [{ id:idea, name:"job", workstreamId:ws } as NonNullable<typeof snapshot.ideas>[number]];
  snapshot.health = (["herdr","registry"] as const).map(source=>({source,ok:true,count:1,error:null}));
  initializeIdeaPins(registry.getDatabase());
  initializeMapReceipts(registry.getDatabase());
  const main = view({key:"codex-app:main",kind:"codex",source:"codex-app"});
  registry.addThread(ws,registry.reconcile([main],9,true).get(main.key)!.id,9);
  const app = view({key:"codex-app:first",kind:"codex",source:"codex-app"});
  const agent = registry.reconcile([app],10,true).get(app.key)!.id;
  registry.setAgentIdea(agent,idea,"user",10);
  const profile = {instance:"fixture",enabledLocal:(id:string)=>id===ws,primary:(id:string)=>id==="first"};
  pinIdeaOwner(registry.getDatabase(),profile,{workstream:ws,idea,threadId:"first",agent});
  const alert = vi.fn(async () => {});
  const issue = vi.fn();
  const service = localIdeaService({registry,runtime,profile,phase:"active",workstream:ws,
    path:":memory:",machine:"local",live:async()=>[...w.occupants.values()],account:()=>null,alert,issue});
  const clock = vi.spyOn(performance,"now").mockReturnValue(1000);
  try {
    service.recover(snapshot, {} as WorkerLifecycle);
    const owner = service.owners.target(ws,"idea:"+idea)!;
    const {local} = service.scheduler;
    const submit = (label:string, followUp?:string) => local.submit(owner,label,
      {idea,label,kind:"claude",brief:"Check fixture",followUp},"record-only").attemptId;
    const attemptId = submit("prior");
    const placement = {provider:"claude",machine:"local",pane:"gone",accountKey:null} as const;
    const started = service.store.beginStart({attemptId,worker:{worker:"missing",session:"old"},placement});
    if (started.kind !== "started") throw Error("start failed");
    const worker = started.attempt.worker!;
    expect(service.store.recordResult({attemptId,worker,outcome:{status:"succeeded",result:"done"}}).kind).toBe("recorded");
    const follow = submit("follow",attemptId);
    service.pump();
    await service.settle();
    expect(issue).toHaveBeenCalledWith("scheduler-error");
    expect(alert).not.toHaveBeenCalled();

    clock.mockReturnValue(30000);
    const other = submit("other");
    service.pump();
    await service.settle();
    expect(service.store.getAttempt(other)?.state).toBe("running");
    expect(issue).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();

    clock.mockReturnValue(61000);
    service.pump();
    await service.settle();
    expect(service.store.getAttempt(follow)?.state).toBe("queued");
    expect(w.promptAgent).toHaveBeenCalledOnce();
    expect(alert).toHaveBeenCalledExactlyOnceWith({kind:"worker-unavailable",id:follow});
  } finally {
    clock.mockRestore();
    await service.close();
  }
});
