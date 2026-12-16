import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { changeLocalMode, inspectStoppedMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { localIdeaProfile } from "../server/localIdeaProfile.ts";
import { ideaOwners } from "../server/ideaOwnership.ts";
import { herdrView, view } from "./helpers.ts";

let home:string, registry:Registry;
beforeEach(()=>{
  home=mkdtempSync(join(tmpdir(),"exit-"));
  vi.stubEnv("HOME",home);
  for(const key of ["CODEX_HOME","AM_HUB_MODE","AM_REGISTRY","AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key,undefined);
  mkdirSync(join(home,".codex"));
  const source=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  source.exec(`CREATE TABLE threads(id TEXT,originator TEXT,archived INTEGER,thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('owner','Codex Desktop',0,'user');`);
  source.close();
  reserveServiceProfile().close();
  registry=new Registry(join(home,".config/agent-manager/registry.db"));
});
afterEach(()=>{ registry.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true}); });

function setup(){
  const pane=herdrView("p","claude","original");
  const chat=(id:string)=>view({key:"codex-app:"+id,source:"codex-app",kind:"codex"});
  const rows=registry.reconcile([pane,chat("main"),chat("owner")],1,true);
  const coordinator=rows.get(pane.key)!.id, agent=rows.get("codex-app:owner")!.id;
  const workstream=registry.createWorkstream("Work",rows.get("codex-app:main")!.id).id;
  registry.setCoordinator(workstream,coordinator);
  const idea=registry.addIdea(workstream,"Task","","user",false).id;
  registry.setAgentIdea(agent,idea,"user");
  const db=registry.getDatabase();
  const ended=(at:number|null)=>db.prepare("update agents set ended_at=? where id=?").run(at,coordinator);
  ended(42);
  const target={workstream,coordinator,session:"original",pane:"p"};
  const owner={workstream,agent,idea,threadId:"owner"};
  return {db,ended,target,owner,op:trialOperator(m=>m.coordinator===coordinator)};
}

it("starts, restores and rolls back without reviving a confirmed stopped registration",()=>{
  const {target,owner,op}=setup();
  expect(()=>op.stage(target,0)).toThrow(/identity/);
  expect(()=>op.stage(target,0,41)).toThrow(/identity/);
  const staged=op.stage(target,0,42);
  expect(()=>op.activate(staged,[owner])).toThrow(/identity/);
  const active=op.activate(staged,[owner],42);
  for(let i=0;i<2;i++){
    const r=reserveModeAwareService();
    try{
      expect(r.mode).toEqual(active);
      expect(ideaOwners(registry.getDatabase(),localIdeaProfile(r,registry)).byThread("owner")).toMatchObject(owner);
    }finally{r.db.close();}
  }
  expect(op.rollback(op.drain(active))).toBeNull();
  expect(registry.getWorkstream(target.workstream)?.coordinator_id).toBe(target.coordinator);
  expect(registry.get(target.coordinator)?.ended_at).toBe(42);
  reserveServiceProfile().close();
});
it("rejects revival, stale evidence, and changes during reconciliation",()=>{
  const {ended,target,owner,op}=setup();
  const expected=op.stage(target,0,42);
  for(const at of [null,43]){
    ended(at);
    expect(()=>op.activate(expected,[owner],42)).toThrow(/identity/);
  }
  ended(42);
  expect(()=>changeLocalMode({op:"activate",expected,confirmedExitAt:42},()=>{ended(44);return true;})).toThrow(/identity/);
  expect(inspectStoppedMode().mode).toEqual(expected);
  expect(op.rollback(expected)).toBeNull();
});
it.each([["p","other"],["q","original"]])("refuses a live alias %s %s",(pane,session)=>{
  const {target,op}=setup();
  registry.reconcile([herdrView(pane,"codex",session)],55,true);
  expect(()=>op.stage(target,0,42)).toThrow(/identity/);
});

it.each([["p","other"],["q","original"]])("blocks a live alias appearing after stage %s %s",(pane,session)=>{
  const {target,owner,op}=setup();
  const staged=op.stage(target,0,42);
  registry.reconcile([herdrView(pane,"codex",session)],55,true);
  expect(()=>op.activate(staged,[owner],42)).toThrow(/identity/);
  expect(inspectStoppedMode().mode).toEqual(staged);
});
it.each([0,-1,1.5])("rejects an invalid exit timestamp %s even if recorded",at=>{
  const {ended,target,op}=setup();
  ended(at);
  expect(()=>op.stage(target,0,at)).toThrow(/identity/);
});
