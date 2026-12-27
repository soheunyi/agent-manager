import {execFileSync} from "node:child_process";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {expect,it,vi} from "vitest";

const seen=vi.hoisted(()=>({} as {binding?:unknown;host?:unknown}));
vi.mock("../server/mergeQueue.ts",async original=>({...await original<object>(),
  mergeQueue:(binding:unknown,host:unknown)=>{Object.assign(seen,{binding,host});return vi.fn();}}));
import {localTrial} from "../server/localTrial.ts";
import {mergeFrame} from "../server/mergeQueue.ts";
import {Registry} from "../server/registry.ts";
import {reserveModeAwareService,reserveServiceProfile} from "../server/registryWriter.ts";
import {trialOperator} from "../server/trialOperator.ts";
import {fixture} from "./idleWorkerFixture.ts";
import {herdrView,view} from "./helpers.ts";

it("gives the merge queue the verified Main of a real active workstream",async()=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),"am-wiring-")));
  vi.stubEnv("HOME",home);
  for(const name of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"])vi.stubEnv(name,undefined);
  const sessions=join(home,".codex/sessions"),log=(id:string)=>join(sessions,"rollout-"+id+".jsonl");
  mkdirSync(sessions,{recursive:true});
  const source=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  source.exec("CREATE TABLE threads(id,originator,archived,thread_source,rollout_path);CREATE TABLE thread_spawn_edges(child_thread_id)");
  for(const id of ["one","main"]){
    source.prepare("INSERT INTO threads VALUES(?,'Codex Desktop',0,'user',?)").run(id,log(id));
    writeFileSync(log(id),"\n");
  }
  reserveServiceProfile().close();
  execFileSync("python3",["-I","-B","-c","import sys;sys.path.insert(0,'plugin/skills/agent-manager');import pr_review as r\nwith r.ledger() as db: pass"],
    {env:{HOME:home,PATH:process.env.PATH}});
  const registry=new Registry(join(home,".config/agent-manager/registry.db"));
  const pane=herdrView("p","claude","original");
  const chat=(id:string)=>view({key:"codex-app:"+id,source:"codex-app",kind:"codex"});
  const ids=registry.reconcile([pane,chat("main"),chat("one")],1,true);
  const main=ids.get("codex-app:main")!.id,agent=ids.get("codex-app:one")!.id,coordinator=ids.get(pane.key)!.id;
  const workstream=registry.createWorkstream("Agent Manager",main).id;
  registry.setCoordinator(workstream,coordinator);
  const idea=registry.addIdea(workstream,"Idea","","user",false).id;
  registry.setAgentIdea(agent,idea,"user");
  const operator=trialOperator(()=>true);
  const mode=operator.stage({workstream},0);
  operator.activate(mode,[{workstream,agent,idea,threadId:"one"}]);
  const reservation=reserveModeAwareService();
  try{
    const f=fixture();
    const ctx={...f.actionCtx(),registry,agents:[{...pane,id:coordinator}],localTrial:mode,
      workstreams:[{id:workstream,name:"Agent Manager",coordinatorId:coordinator,mainId:main,threadIds:[agent,main]}]};
    const live=localTrial(reservation,registry,f.runtime,{context:()=>ctx,live:async()=>[],screen:async()=>"",account:()=>null,issue:vi.fn()})!;
    const [binding,host]=[seen.binding,seen.host] as unknown as [Parameters<typeof mergeFrame>[0],Parameters<typeof mergeFrame>[1]];
    expect(host.main!()).toMatchObject({workstream,agent:main,threadId:"main"});
    await new Promise(resolve=>setTimeout(resolve,5));
    const issued=Date.now(),nonce="ab1234567890abcd";
    writeFileSync(log("main"),JSON.stringify({type:"response_item",timestamp:new Date(issued).toISOString(),payload:{type:"message",role:"user",id:"m",
      content:[{type:"input_text",text:"approve #17 "+nonce}],internal_chat_message_metadata_passthrough:{content_item_kinds:["user.text"],
        content_item_metadata:[{provenance:{type:"user"}}]}}})+"\n");
    const ready={...host,current:()=>true}; // Admission needs a live worker pool, which this fixture does not have.
    const owner=await mergeFrame(binding,ready,"owner",{idea});
    expect(owner).toMatchObject({agent,threadId:"one"});
    const fields={owner,pr:17,nonce,issued};
    expect(await mergeFrame(binding,ready,"approval",fields)).toMatchObject({decision:"approved",id:"m"});
    source.exec("UPDATE threads SET archived=1 WHERE id='main'");
    expect(host.main!()).toBeNull();
    expect(await mergeFrame(binding,ready,"approval",fields)).toEqual({});
    await live.service.close();
  }finally{
    if(reservation.db.isOpen)reservation.db.close();
    registry.close();source.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});
  }
});
