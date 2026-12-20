import { IdeaRequests } from "../server/ideaRequests.ts";
import { ExecutionStore } from "../server/executionStore.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { missingDefaultSocket } from "../server/codexIdeaReader.ts";
import { withIdeaResultOwner } from "../server/codexDirect.ts";
import { desktopCommands } from "../server/localTrial.ts";
import { prepareIdeaProof } from "../server/ideaCaller.ts";

let dir: string;
const binding = { threadId:"chat", agent:"a", generation:18, workstream:"w", idea:"i" };
const raw = '{"op":"dispatch","key":"one","label":"Check","brief":"Check (r-t)^2 now."}';
// Native display of the single argv value, including the final quoted apostrophe.
const command = String.raw`/bin/zsh -lc "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '{\"op\":\"dispatch\",\"key\":\"one\",\"label\":\"Check\",\"brief\":\"Check (r-t)"'^2 now."}'"'"`;
const reader = desktopCommands(() => { throw Error("unexpected inbox"); });
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(),"am-stdio-")));
  vi.stubEnv("HOME",dir);
  vi.stubEnv("CODEX_HOME",undefined);
  vi.stubEnv("AM_CODEX_APP_SERVER_SOCKET",undefined);
  vi.stubEnv("PATH",dir+delimiter+process.env.PATH);
  const home=join(dir,".codex");
  mkdirSync(join(home,"sessions"),{recursive:true});
  const file=join(home,"sessions","rollout-chat.jsonl");
  writeFileSync(file,JSON.stringify({type:"event_msg",payload:{type:"task_started",turn_id:"turn"}})+"\n");
  const db=new DatabaseSync(join(home,"state_5.sqlite"));
  db.exec("create table threads(id,archived,originator,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id)");
  db.prepare("insert into threads values('chat',0,'Codex Desktop','user',?)").run(file);
  db.close();
  writeFileSync(join(dir,"items"),"[]");
  writeFileSync(join(dir,"codex"),`#!/usr/bin/env node
if(process.argv.slice(2).join(" ")!=="app-server --stdio")process.exit(1);
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id,method}=JSON.parse(line);
  if(method==="initialized")return;
  const result={
    initialize:{},
    "thread/read":{thread:{id:"chat",status:{type:"notLoaded"}}},
    "thread/turns/list":{data:[{id:"turn",status:"interrupted",items:JSON.parse(require("node:fs").readFileSync(process.env.HOME+"/items"))}]}
  }[method];
  console.log(JSON.stringify({id,result}));
});
`,{mode:0o700});
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});

it("verifies the same Desktop turn and exact receipt without a daemon",async()=>{
  const proof=await prepareIdeaProof("chat",raw,()=>binding,reader.read,()=>40000);
  const item={type:"commandExecution",id:"c",source:"unifiedExecStartup",command,
    status:"completed",exitCode:0,startedAtMs:39990,completedAtMs:40000,aggregatedOutput:proof.marker};
  writeFileSync(join(dir,"items"),JSON.stringify([{...item,command:command+" | cat"}]));
  expect(await proof.verify()).toBeNull();
  writeFileSync(join(dir,"items"),JSON.stringify([item]));
  expect(await proof.verify()).toMatchObject({turnId:"turn",itemId:"c",binding,raw});
  expect(await proof.verify()).toBeNull();
});
it("blocks writes and respects explicit and existing owner sockets",async()=>{
  await expect(withIdeaResultOwner(rpc=>rpc("turn/start",{}))).rejects.toThrow("Read-only");
  vi.stubEnv("AM_CODEX_APP_SERVER_SOCKET","/custom");
  expect(missingDefaultSocket()).toBe(false);
  vi.stubEnv("AM_CODEX_APP_SERVER_SOCKET",undefined);
  const path=join(dir,".codex","app-server-control");
  mkdirSync(path);
  writeFileSync(join(path,"app-server-control.sock"),"");
  expect(missingDefaultSocket()).toBe(false);
});

it("accepts a linked status request only after proof, even when the proxy exits",async()=>{
  const store=new ExecutionStore(":memory:");
  try {
    const reply=vi.fn(async()=>true);
    const unexpected=()=>{ throw Error("unexpected worker action"); };
    const service=new IdeaRequests({
      lookup:()=>binding, store, local:{submit:unexpected,cancel:unexpected},
      schedule:unexpected, reply, issue:unexpected,
    },reader.read);
    const body={thread:"chat",raw:'{"op":"status","key":"one"}'};
    const start=Date.now();
    const result=await service.receive("fixture","Bearer fixture",body);
    expect(result.status).toBe(202);
    if(result.status!==202)throw Error("missing proof");
    expect(reply).not.toHaveBeenCalled();
    const cmd="python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '"+body.raw+"'";
    writeFileSync(join(dir,"items"),JSON.stringify([{
      type:"commandExecution",id:"check",source:"unifiedExecStartup",command:"/bin/zsh -lc "+JSON.stringify(cmd),
      status:"completed",exitCode:0,startedAtMs:start,completedAtMs:Date.now(),aggregatedOutput:result.marker,
    }]));
    await result.settled;
    expect(reply).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      {op:"status",key:"one",state:"not-found"},expect.any(Function));
  } finally { store.close(); }
});
