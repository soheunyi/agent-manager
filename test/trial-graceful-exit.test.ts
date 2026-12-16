import { expect, it, vi } from "vitest";
import { resetPaneToShell, type HerdrAgent, type HerdrPane } from "../server/herdr.ts";
import { trackAgyLaunch, withAgyLaunch } from "../server/dispatch/agySession.ts";

it.each(["codex","claude","agy"])("does not force %s to exit on timeout",async kind=>{
  let now=0;
  const events: [number,string][]=[];
  const getPane=async()=>({pane_id:"p",agent:kind,agent_status:"idle"} as HerdrPane);
  await expect(resetPaneToShell("p",{
    getPane,expectedKind:kind,gracefulOnly:true,now:()=>now,sleep:async ms=>{now+=ms;},
    sendPaneText:async(_,text)=>{events.push([now,text]);},
    sendPaneKeys:async(_,keys)=>{events.push([now,keys.join(",")]);},
  })).rejects.toMatchObject({code:"timeout"});
  expect(events).toEqual([[0,"/exit"],[kind==="codex"?600:0,"enter"]]);
});

it("keeps verified AGY identity when completion arrives first and defers to the native ID thereafter",async()=>{
  const pane="completed";
  const row={pane_id:pane,agent:"agy",name:"test",agent_status:"working"} as HerdrAgent;
  const proc={pid:10,name:"antigravity",argv:["agy","--conversation","pinned"]};
  const inspect=async()=>({pane_id:pane,foreground_processes:[proc]});
  const opened=vi.fn(async()=>true);
  const read=()=>withAgyLaunch(row,inspect,opened);
  trackAgyLaunch(pane,"test","pinned");
  expect((await read()).agent_session?.value).toBe("pinned");
  row.completion_seq=123;
  row.agent_status="done";
  expect((await read()).agent_session?.value).toBe("pinned");
  proc.pid++;
  expect((await read()).agent_session).toBeUndefined();
  proc.pid--;
  row.agent_session={source:"herdr:antigravity_cli",value:"native"};
  expect((await read()).agent_session).toEqual(row.agent_session);
  row.agent_session=null;
  expect((await read()).agent_session).toBeNull();
});
