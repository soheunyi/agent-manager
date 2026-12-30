import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";

import { formatHookContextHeader } from "../server/hookContext.ts";
import { buildMainHandoff } from "../server/mainHandoff.ts";
import { extractSnapshotAlertEvents, NotificationDispatcher } from "../server/notificationDispatcher.ts";
import { snapshotOpenTarget } from "../server/open.ts";
import { Registry } from "../server/registry.ts";
import { IdeaInspector } from "../web/src/IdeaMap.tsx";
import { needsOf, strayNeeds, type World } from "../web/src/overview/model.ts";
import { NeedDock, type NeedActions } from "../web/src/overview/NeedDock.tsx";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";
import { visibleSnapshot } from "../web/src/visibleSnapshot.ts";
import { herdrView } from "./helpers.ts";

const ws: WorkstreamView = {id:"ws",name:"Project",threadIds:[],mainId:null,coordinatorId:"coord",
  workerRouting:{mode:"server",state:"active",eligibleIdeas:[]}};
const legacy = {...ws,workerRouting:undefined};
const parked = {...herdrView("p","codex"),id:"coord",title:"reserved seat",status:"stopped" as const,
  stopped:{paneId:"p",agentSession:"old",stoppedAt:1}};
const worker = {...herdrView("w","claude"),id:"worker",ideaId:ws.id,status:"blocked" as const};
const snap: Snapshot = {generatedAt:1,agents:[parked],workstreams:[ws],health:[]};

const worldOf=(agents:Snapshot["agents"],workstreams:WorkstreamView[]):World=>
  ({agents,workstreams,ideas:[],places:placeIndex(agents,workstreams,[]),held:[],now:5});
const needsIn=(world:World)=>[...world.workstreams.flatMap(w=>needsOf(w,world)),...strayNeeds(world)];

it("hides only parked seats without changing the wire snapshot and suppresses retired alerts",()=>{
  const other={...legacy,id:"other",coordinatorId:"live"};
  const agents=[parked,worker,{...parked,id:"live",key:"other"}];
  const workstreams=[ws,other];
  const visible=visibleSnapshot({...snap,agents,workstreams})!;
  expect(visible.agents.map(a=>a.id)).toEqual(["worker","live"]);
  expect(agents).toHaveLength(3);
  expect(ws.coordinatorId).toBe("coord");
  expect(snapshotOpenTarget(parked,snap)).toBeNull();
  expect(snapshotOpenTarget(parked,{...snap,workstreams:[legacy]})?.kind).toBe("resume");
  expect(needsIn(worldOf(agents,workstreams)).map(n=>n.id)).toEqual(["agent:"+worker.key]);
  expect(extractSnapshotAlertEvents({...snap,agents,workstreams}).map(a=>a.kind)).toEqual(["worker_blocked"]);
  expect(renderToStaticMarkup(createElement(NeedDock,{needs:needsIn(worldOf([parked],[ws])),notices:[],act:{} as NeedActions,inIdea:false,room:3}))).toBe("");
});

it.each(["active","no-eligible-idea","unavailable","draining"] as const)("removes parked seat warnings and controls when %s",state=>{
  const stream={...ws,workerRouting:{...ws.workerRouting!,state}};
  const visible=visibleSnapshot({...snap,workstreams:[stream]})!;
  const page=(section:"workstreams"|"sessions")=>renderToStaticMarkup(createElement(OverviewShell,{
    snapshot:visible,places:placeIndex(visible.agents,[stream],[]),now:5,lost:false,section,
    onSection:vi.fn(),flash:vi.fn(),renderOpen:()=>null,children:null,
  }));
  // The details of Main, with the seat still in the list of agents.
  const details=renderToStaticMarkup(createElement(IdeaInspector,{
    nodeId:ws.id,ws:stream,ideas:[],members:[parked],allAgents:[parked],rootFinding:null,now:5,flash:vi.fn(),renderOpen:()=>null,
  }));
  expect(details).toContain({
    active:"to request workers automatically","no-eligible-idea":"to request workers automatically",
    unavailable:"Worker dispatch is unavailable",draining:"Worker dispatch is draining",
  }[state]);
  for (const html of [page("workstreams"),page("sessions"),details]) {
    expect(html).toContain("Project");
    expect(html).not.toMatch(/coordinator|reserved seat/i);
  }
});

it("retires old alerts silently and keeps worker approvals",async()=>{
  const reg=new Registry(":memory:");
  try {
    const send=vi.fn(async()=>({stdout:"",stderr:""}));
    const dispatcher=new NotificationDispatcher({store:reg.notifications,platform:"darwin",execFileImpl:send,
      env:{AM_MACOS_NOTIFICATIONS:"1",AM_PUSH_COOLDOWN_MS:"0"},uiBaseUrl:"http://127.0.0.1:7777"});
    await dispatcher.syncNow({...snap,workstreams:[legacy]},undefined,1);
    expect(send).not.toHaveBeenCalled();
    await dispatcher.syncNow(snap,undefined,2);
    expect(reg.notifications.activeEpisodeCount()).toBe(0);
    expect(send).not.toHaveBeenCalled();
    const blocked={...herdrView("p","codex"),id:"coord",status:"blocked" as const};
    await dispatcher.syncNow({...snap,agents:[blocked,worker]},undefined,3);
    expect(send).toHaveBeenCalledOnce();
    expect(reg.notifications.listActive("macos").map(row=>row.kind)).toEqual(["worker_blocked"]);
  } finally {reg.close();}
});

it("uses server dispatch guidance in hooks and Main handoffs",()=>{
  const header=formatHookContextHeader({workstream:ws,workerRouting:ws.workerRouting,isMain:true,...{coordinator:{pane:"stale"}}});
  expect(header).toContain("dispatch=server");
  expect(header).not.toContain("coord=");
  const {handoff}=buildMainHandoff({workstream:ws,...{coordinator:{title:"old",status:"stopped",paneId:"p"}},
    main:null,rootFinding:null,ideas:[],todos:[],workers:[],recentTurns:[],now:10});
  expect(handoff).toContain("Server dispatch");
  expect(handoff).not.toMatch(/coordinator/i);
});
