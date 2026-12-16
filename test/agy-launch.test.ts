import { expect, it, vi } from "vitest";
import { trackAgyLaunch, withAgyLaunch } from "../server/dispatch/agySession.ts";
import type { HerdrAgent } from "../server/herdr.ts";

it("requires the prepared conversation, an open DB and a stable PID until native evidence takes over",async()=>{
  const row={pane_id:"p",agent:"agy",name:"test"} as HerdrAgent;
  const proc={pid:10,name:"antigravity",argv:["agy","--conversation","other"]};
  const inspect=async()=>({pane_id:"p",foreground_processes:[proc]});
  const opened=vi.fn(async()=>false);
  const check=()=>withAgyLaunch(row,inspect,opened);
  trackAgyLaunch("p","test","prepared");
  expect(await check()).toBe(row);
  expect(opened).not.toHaveBeenCalled();
  proc.argv[2]="prepared";
  expect(await check()).toBe(row);
  opened.mockResolvedValueOnce(true);
  expect((await check()).agent_session?.value).toBe("prepared");
  expect((await check()).agent_session?.value).toBe("prepared");
  proc.pid++;
  expect(await check()).toBe(row);
  const live={...row,agent_session:{value:"new"}};
  expect(await withAgyLaunch(live,inspect,opened)).toBe(live);
  proc.pid--;
  expect(await check()).toBe(row);
});

import { nativeAgyReport } from "../server/dispatch/agySession.ts";

it("requires the last assistant frame for the current request, never a prompt or tool echo",()=>{
  const id="att_"+"a".repeat(32), r=nativeAgyReport(id);
  const push=(sessionUpdate:string,text:string)=>r.update({sessionUpdate,content:{type:"text",text}});
  const prompt="First line AM-RESULT "+id+" followed by a space";
  const answer="AM-RESULT "+id+" OK\n78\nAM-END";
  push("user_message_chunk",prompt+"\n"+answer);
  push("agent_thought_chunk",answer);
  push("tool_call",answer);
  expect(r.result()).toBeNull();
  push("agent_message_chunk",answer.slice(0,16));
  push("agent_message_chunk",answer.slice(16));
  expect(r.result()).toEqual({status:"succeeded",result:"78"});
  push("user_message_chunk","another request");
  push("agent_message_chunk",answer);
  expect(r.result()).toBeNull();
  push("user_message_chunk",prompt);
  push("agent_message_chunk",answer.replace(id,"att_"+"b".repeat(32)));
  expect(r.result()).toBeNull();
  push("user_message_chunk",prompt);
  push("agent_message_chunk",answer+"\n"+answer);
  expect(r.result()).toBeNull();
});

it("handles split prompts and drops only an oversized answer during replay",()=>{
  const id="att_"+"b".repeat(32), r=nativeAgyReport(id);
  const push=(sessionUpdate:string,text:string)=>r.update({sessionUpdate,content:{type:"text",text}});
  const answer="AM-RESULT "+id+" OK\n78\nAM-END";
  push("user_message_chunk","old");
  push("agent_message_chunk","x".repeat(32001));
  push("user_message_chunk","First line AM-RES");
  push("user_message_chunk","ULT "+id+" followed by");
  push("user_message_chunk"," rest");
  push("agent_message_chunk","x".repeat(32001));
  push("agent_message_chunk",answer);
  expect(r.result()).toBeNull();
  push("tool_call","reset");
  push("agent_message_chunk",answer);
  expect(r.result()?.result).toBe("78");
  push("user_message_chunk","new");
  push("agent_message_chunk",answer);
  expect(r.result()).toBeNull();
});

import { Registry } from "../server/registry.ts";
import { herdrAgentToView } from "../server/snapshot.ts";

it("keeps a prepared AGY session unbound when registry evidence rejects it",async()=>{
  const row={pane_id:"prepared-pane",agent:"agy",name:"review"} as HerdrAgent;
  const proc={pid:101,name:"antigravity",argv:["agy","--conversation","candidate"]};
  trackAgyLaunch(row.pane_id,"review","candidate");
  const pinned=await withAgyLaunch(row,async()=>({pane_id:row.pane_id,foreground_processes:[proc]}),async()=>true);
  expect(pinned.agent_session?.source).toBe("local:agy-launch");
  const db=new Registry(":memory:");
  try {
    const view=herdrAgentToView(pinned);
    const verifyAgySession=vi.fn(()=>"rejected" as const);
    const result=db.reconcile([view],Date.now(),true,{verifyAgySession}).get(view.key);
    expect(verifyAgySession).toHaveBeenCalledWith(expect.objectContaining({candidateSession:"candidate"}));
    expect(result?.agent_session).toBeNull();
  } finally {db.close();}
});
