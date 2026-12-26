import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(),"alerts #"));
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const registry=join(dir,"registry.db"), execution=join(dir,"execution.db");
  const r = new DatabaseSync(registry);
  r.exec(`
    CREATE TABLE main_exceptions(workstream,kind,item,message,recipient);
    CREATE TABLE messages(id,to_agent_id,sent_at,read_at);
    CREATE TABLE local_dispatch_binding(agent,attempt,generation);
    CREATE TABLE dispatch_workers(agent_id,workstream_id,last_task_at);
    INSERT INTO main_exceptions VALUES
      ('ws','worker-unavailable','a',1,'private-main'),
      ('ws','worker-unavailable','b',2,'private-main'),
      ('ws','uncertain-execution','b',3,'private-main'),
      ('other','worker-unavailable','c',4,'private-main'),
      ('ws','worker-unavailable','d',5,'private-main');
    INSERT INTO messages VALUES (1,'private-main',120,123),(2,'private-main',141,NULL),
      (3,'private-main',150,151),(4,'private-main',160,161),(5,'other',170,171);
    INSERT INTO local_dispatch_binding VALUES ('private-worker','a',1),('x','b',9);
    INSERT INTO dispatch_workers VALUES ('private-worker','ws',60120),('x','ws',180);
  `);
  r.close();
  const e=new DatabaseSync(execution);
  e.exec(`
    CREATE TABLE tasks(task_id,workstream,payload);
    CREATE TABLE attempts(attempt_id,task_id,worker,created_at,state);
    CREATE TABLE assignments(attempt_id,generation);
    CREATE TABLE results(attempt_id,status,recorded_at);
    INSERT INTO tasks VALUES ('t','ws','{"protocol":"agent-manager-local-v1","brief":"private-data"}'),
      ('u','other','{"protocol":"agent-manager-local-v1"}'),('v','ws','{}');
    INSERT INTO attempts VALUES ('a','t','private-worker',100,'succeeded'),('b','t','x',130,'unknown'),
      ('c','t',NULL,140,'queued'),('d','t',NULL,150,'abandoned'),('e','t',NULL,160,'queued'),
      ('f','u',NULL,100,'queued'),('g','v',NULL,100,'queued');
    INSERT INTO assignments VALUES ('a',1),('b',2);
    INSERT INTO results VALUES ('a','succeeded',70000);
  `);
  e.close();
  return {registry,execution,run:(...args:string[])=>spawnSync("python3",["-I","-B","scripts/worker_alerts.py",
    "--registry",registry,"--execution",execution,"--workstream","ws",...args],{encoding:"utf8"})};
}

it("joins by attempt, workstream, recipient and generation and never emits private fields",()=>{
  const {registry,execution,run}=fixture();
  const original=[registry,execution].map(f=>readFileSync(f));
  const result=run();
  expect(result.status).toBe(0);
  expect(result.stdout).not.toContain("private");
  expect(JSON.parse(result.stdout)).toEqual({attempts:5,alerts:3,alerts_per_100_attempts:60,alerted_attempts:{
    current_states:{succeeded:1,unknown:1,abandoned:1}, inbox_pickups:1,missing_or_invalid_message:1,
    with_assignment:2,missing_comparable_assignment_time:2,assigned_at_or_before_alert:0,
    assigned_within_60s_after_alert:1,assigned_later_than_60s:0,success_recorded_after_alert:1,
  }});
  expect([registry,execution].map(f=>readFileSync(f))).toEqual(original);
});
it("selects by attempt creation, includes later evidence, and distinguishes empty from zero",()=>{
  const {run}=fixture();
  const window=(from:number,to:number)=>JSON.parse(run("--since-ms",String(from),"--until-ms",String(to)).stdout);
  expect(window(100,130)).toMatchObject({attempts:1,alerts:1,alerted_attempts:{success_recorded_after_alert:1}});
  expect(window(160,161)).toMatchObject({attempts:1,alerts_per_100_attempts:0});
  expect(window(161,170)).toMatchObject({attempts:0,alerts_per_100_attempts:null});
  expect(run("--since-ms","100","--until-ms","100").status).not.toBe(0);
});

it("finds the single profile ledger and counts same-time and late placements",()=>{
  const {registry,execution}=fixture();
  const id="550e8400-e29b-41d4-a716-446655440000";
  const writer=join(registry,"..","writer");
  mkdirSync(writer);
  renameSync(execution,join(writer,"local-"+id+".db"));
  const db=new DatabaseSync(registry);
  try {
    db.exec(`
      CREATE TABLE local_trial(instance);
      INSERT INTO local_trial VALUES ('${id}');
      UPDATE dispatch_workers SET last_task_at=120 WHERE agent_id='private-worker';
      UPDATE local_dispatch_binding SET generation=2 WHERE agent='x';
      UPDATE dispatch_workers SET last_task_at=60142 WHERE agent_id='x';
    `);
    const auto=()=>spawnSync("python3",["-I","-B","scripts/worker_alerts.py","--registry",registry],{encoding:"utf8"});
    const result=auto();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).alerted_attempts).toMatchObject({
      assigned_at_or_before_alert:1,assigned_within_60s_after_alert:0,assigned_later_than_60s:1,
    });
    db.exec("INSERT INTO local_trial VALUES ('another-instance')");
    const ambiguous=auto();
    expect(ambiguous.status).not.toBe(0);
    expect(ambiguous.stderr).toContain("--execution PATH");
  } finally { db.close(); }
});

it.each([
  ["notice before creation","UPDATE messages SET sent_at=99 WHERE id=1","",1,0,1,0],
  ["pickup before notice","UPDATE messages SET read_at=119 WHERE id=1","",0,0,0,1],
  ["assignment before creation","UPDATE dispatch_workers SET last_task_at=99","",0,1,1,1],
  ["result before notice","","UPDATE results SET recorded_at=119",0,1,0,0],
  ["result at notice","","UPDATE results SET recorded_at=120",0,1,0,0],
  ["attempt not successful","","UPDATE attempts SET state='unknown'",0,1,0,0],
  ["result not successful","","UPDATE results SET status='failed'",0,1,0,0],
] as const)("rejects inconsistent evidence: %s",(_,registrySql,executionSql,invalid,pickups,missing,success)=>{
  const {registry,execution,run}=fixture();
  const db=new DatabaseSync(registrySql?registry:execution);
  try { db.exec(registrySql || executionSql); } finally { db.close(); }
  const result=run("--since-ms","100","--until-ms","130");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({attempts:1,alerts:1,alerted_attempts:{
    missing_or_invalid_message:invalid,inbox_pickups:pickups,
    missing_comparable_assignment_time:missing,success_recorded_after_alert:success,
    assigned_at_or_before_alert:0,assigned_within_60s_after_alert:1-missing,
  }});
});
