import { expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Registry } from "../server/registry.ts";
import { localTrial } from "../server/localTrial.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { view, herdrView } from "./helpers.ts";
import { ideaScope } from "../server/executionStore.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";

vi.mock("../server/codexDirect.ts", async importOriginal=>({
  ...await importOriginal<typeof import("../server/codexDirect.ts")>(),
  withIdeaResultOwner: (run:Function)=>run(async(method:string)=>{
    if(method!=="thread/read") throw Error("unexpected native write");
    return {thread:{id:"one",status:{type:"notLoaded"}}};
  })
}));

it("routes a notLoaded trial owner through the service to the real inbox and wake",async()=>{
  const home=mkdtempSync(join(tmpdir(),"desktop-service-"));
  vi.stubEnv("HOME",home);
  for(const key of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256","AM_CODEX_SECOND_WORKERS"]) vi.stubEnv(key,undefined);
  mkdirSync(join(home,".codex"));
  const db=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  db.exec("create table threads(id,originator,archived,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id);insert into threads values('one','Codex Desktop',0,'user',null)");
  db.close();
  reserveServiceProfile().close();
  const registry=new Registry(join(home,".config/agent-manager/registry.db"));
  const pane=herdrView("p","claude","original");
  const app=view({key:"codex-app:one",kind:"codex",source:"codex-app"});
  const main=view({key:"codex-app:main",kind:"codex",source:"codex-app"});
  const ids=registry.reconcile([pane,app,main],1,true);
  const agent=ids.get(app.key)!.id, coordinator=ids.get(pane.key)!.id;
  const workstream=registry.createWorkstream("Work",ids.get(main.key)!.id).id;
  registry.setCoordinator(workstream,coordinator);
  const idea=registry.addIdea(workstream,"Idea","","user",false).id;
  registry.setAgentIdea(agent,idea,"user");
  const op=trialOperator(()=>true);
  op.activate(op.stage({workstream,coordinator,session:"original",pane:"p"},0),[{workstream,agent,idea,threadId:"one"}]);
  const reservation=reserveModeAwareService();
  const w=fixture(), queueCodexNotice=vi.fn(async()=>{});
  const ctx={...w.actionCtx(),registry,agents:[{...app,id:agent,ideaId:idea,app:{...app.app!,id:"one"}}],queueCodexNotice};
  const trial=localTrial(reservation,registry,w.runtime,{context:()=>ctx,live:async()=>[],screen:async()=>"",account:()=>null,issue:vi.fn()})!;
  try {
    const s=trial.service;
    const snapshot={...w.snapshot,workstreams:[{...w.snapshot.workstreams![0]!,id:workstream}],
      health:["herdr","registry"].map(source=>({source,ok:true,count:1,error:null}))} as typeof w.snapshot;
    s.recover(snapshot,{} as WorkerLifecycle);
    const owner={...s.owners.byThread("one")!,scope:ideaScope(idea)};
    const {task}=s.store.submitLocalTask(owner,"job",{request:{idea},completion:"individual"});
    const a=s.store.queueAttempt({taskId:task.taskId,attemptKey:"initial"});
    if(a.kind!=="queued")throw Error("not queued");
    const attemptId=a.attempt.attemptId;
    const start=s.store.beginStart({attemptId,worker:{worker:"worker",session:"session"},
      placement:{machine:"local",pane:"p1",provider:"claude",accountKey:null}});
    if(start.kind!=="started")throw Error("not started");
    s.store.recordResult({attemptId,worker:start.attempt.worker!,outcome:{status:"succeeded",result:"fixture-result"}});
    s.pump();
    await s.settle();
    const rows=registry.inbox(agent);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toContain("fixture-result");
    expect(queueCodexNotice).toHaveBeenCalledWith("one",rows[0]!.id);
  } finally {
    await trial.service.close();
    reservation.db.close();
    registry.close();
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  }
});
