import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { retireLocalSeats, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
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
  return {db,ended,target,owner,op:trialOperator(m=>m.workstream===workstream)};
}

it("stages and recovers with no coordinator registration or session",()=>{
  const {db,target,owner,op}=setup();
  db.exec("UPDATE workstreams SET coordinator_id=NULL");
  const staged=op.stage({workstream:target.workstream},0);
  const active=op.activate(staged,[owner]);
  db.prepare("DELETE FROM agents WHERE id=?").run(target.coordinator);
  const service=reserveModeAwareService();
  try {
    expect(service.mode).toEqual(active);
    expect(ideaOwners(db,localIdeaProfile(service,registry)).byThread("owner")).toMatchObject(owner);
    expect(service.mode).not.toHaveProperty("coordinator");
  } finally {service.db.close();}
});

it("requires a stopped seat, backs up before retiring and recovers across both commits",async()=>{
  const {db,target,owner,op,ended}=setup();
  const active=op.activate(op.stage({workstream:target.workstream},0),[owner]);
  const oldAuthority=()=>{
    const auth=new DatabaseSync(join(home,".config/agent-manager/writer/authority.db"));
    try {
      auth.exec(`DROP TABLE local_dispatch_mode;
CREATE TABLE local_dispatch_mode(
  id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL, workstream TEXT NOT NULL,
  generation INTEGER NOT NULL, coordinator TEXT NOT NULL, session TEXT NOT NULL, pane TEXT NOT NULL,
  registry TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('staged','active','draining'))
) STRICT`);
      auth.prepare("INSERT INTO local_dispatch_mode VALUES(1,?,?,?,?,?,?,?,?)").run(active.instance,
        active.workstream,active.generation,target.coordinator,target.session,target.pane,active.registry,"active");
    } finally {auth.close();}
  };
  oldAuthority();
  expect(()=>reserveModeAwareService()).toThrow();
  ended(null);
  await expect(retireLocalSeats()).rejects.toThrow(/stopped/);
  expect(db.prepare("SELECT coordinator_id FROM workstreams").get()?.coordinator_id).toBe(target.coordinator);
  ended(42);
  const path=String(await retireLocalSeats());
  const backup=new DatabaseSync(join(path,"registry.db"),{readOnly:true});
  try {
    expect(backup.prepare("SELECT coordinator_id FROM workstreams").get()?.coordinator_id).toBe(target.coordinator);
  } finally {backup.close();}
  expect(db.prepare("SELECT coordinator_id FROM workstreams").get()?.coordinator_id).toBeNull();
  oldAuthority(); // crash after registry commit
  expect(await retireLocalSeats()).toBe(path);
  expect(await retireLocalSeats()).toBe("Already migrated");
  const service=reserveModeAwareService();
  try {
    expect(service.mode).toEqual(active);
    expect(ideaOwners(db,localIdeaProfile(service,registry)).byThread("owner")).toMatchObject(owner);
    await expect(retireLocalSeats()).rejects.toThrow(/already active/);
  } finally {service.db.close();}
});

it("retires stopped registrations on an unpinned local profile without enrolling it",async()=>{
  const {db,target}=setup();
  expect(await retireLocalSeats()).toContain("-retire-");
  expect(db.prepare("SELECT coordinator_id FROM workstreams").get()?.coordinator_id).toBeNull();
  expect(db.prepare("SELECT ended_at FROM agents WHERE id=?").get(target.coordinator)?.ended_at).toBe(42);
  const service=reserveModeAwareService();
  try {expect(service.mode).toBeNull();} finally {service.db.close();}
});

it.each([false,true])("backs up any pre-enrollment review ledger regardless of seat order (ledger %s)",async existing=>{
  const {db}=setup();
  const dir=join(home,".config/agent-manager/reviews");
  if (existing) {
    const pane=herdrView("second","claude","other");
    const agent=registry.reconcile([pane],2,true).get(pane.key)!.id;
    const second=registry.createWorkstream("Agent Manager",null);
    registry.setCoordinator(second.id,agent);
    db.prepare("UPDATE agents SET ended_at=74 WHERE id=?").run(agent);
    mkdirSync(dir,{recursive:true});
    const ledger=new DatabaseSync(join(dir,"pr-review.db"));
    ledger.exec("CREATE TABLE reviews(pr); INSERT INTO reviews VALUES(99)");
    ledger.close();
  } else db.exec("UPDATE workstreams SET name='Agent Manager'");
  const backup=String(await retireLocalSeats());
  expect(db.prepare("SELECT 1 FROM workstreams WHERE coordinator_id IS NOT NULL").get()).toBeUndefined();
  if (existing) {
    const saved=new DatabaseSync(join(backup,"pr-review.db"),{readOnly:true});
    try {expect(saved.prepare("SELECT pr FROM reviews").get()?.pr).toBe(99);}
    finally {saved.close();}
  } else expect(backup).toContain("-retire-");
});
