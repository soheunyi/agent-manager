import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { createCoordinatorRotationRuntime, type CoordinatorRotationRuntimeDeps } from "../server/coordinatorRotationRuntime.ts";
import { formatHookContextHeader } from "../server/hookContext.ts";
import { buildMainHandoff } from "../server/mainHandoff.ts";
import { extractSnapshotAlertEvents, NotificationDispatcher } from "../server/notificationDispatcher.ts";
import { snapshotOpenTarget } from "../server/open.ts";
import { Registry } from "../server/registry.ts";
import { Alerts, alertLines } from "../web/src/Alerts.tsx";
import { WorkstreamCard } from "../web/src/Following.tsx";
import { visibleSnapshot } from "../web/src/visibleSnapshot.ts";
import { herdrView } from "./helpers.ts";

const ws: WorkstreamView = {id:"ws",name:"Project",threadIds:[],mainId:null,coordinatorId:"coord",
  workerRouting:{mode:"server",state:"active",eligibleIdeas:[]}};
const legacy = {...ws,workerRouting:undefined};
const parked = {...herdrView("p","codex"),id:"coord",title:"reserved seat",status:"stopped" as const,
  stopped:{paneId:"p",agentSession:"old",stoppedAt:1}};
const worker = {...herdrView("w","claude"),id:"worker",ideaId:ws.id,status:"blocked" as const};
const snap: Snapshot = {generatedAt:1,agents:[parked],workstreams:[ws],health:[]};

it("hides only parked seats without changing the wire snapshot or removing legacy alerts",()=>{
  const other={...legacy,id:"other",coordinatorId:"live"};
  const agents=[parked,worker,{...parked,id:"live",key:"other"}];
  const workstreams=[ws,other];
  const visible=visibleSnapshot({...snap,agents,workstreams})!;
  expect(visible.agents.map(a=>a.id)).toEqual(["worker","live"]);
  expect(agents).toHaveLength(3);
  expect(ws.coordinatorId).toBe("coord");
  expect(snapshotOpenTarget(parked,snap)).toBeNull();
  expect(snapshotOpenTarget(parked,{...snap,workstreams:[legacy]})?.kind).toBe("resume");
  const places=placeIndex(agents,workstreams,[]);
  expect(alertLines(agents,workstreams,places).map(a=>a.key)).toEqual(["blocked-"+worker.key,"stopped-other"]);
  expect(extractSnapshotAlertEvents({...snap,agents,workstreams}).map(a=>a.kind)).toEqual(["worker_blocked","coordinator_stopped"]);
  expect(renderToStaticMarkup(createElement(Alerts,{agents:[parked],workstreams:[ws],places,flash:vi.fn()}))).toBe("");
});

it.each(["active","no-eligible-idea","unavailable","draining"] as const)("removes parked card warnings and controls when %s",state=>{
  const stream={...ws,workerRouting:{...ws.workerRouting!,state}};
  const html=renderToStaticMarkup(createElement(WorkstreamCard,{
    ws:stream,workstreams:[stream],agents:[parked],ideas:[],now:5,query:"",missing:0,unavailable:[],
    roots:[],rootFindings:{},expanded:true,expandedParents:new Set<string>(),showAllSubagents:true,
    onToggle:vi.fn(),onToggleParent:vi.fn(),flash:vi.fn(),renderOpen:()=>null,renderTimeline:()=>null,
    renderWorker:n=>n.agent.title,actions:{create:async()=>false,rename:vi.fn(),setMain:vi.fn(),addThread:vi.fn(),removeThread:vi.fn(),remove:vi.fn()},
  }));
  expect(html).toContain("Server dispatch");
  expect(html).not.toMatch(/coordinator|reserved seat/i);
});

it("does not restart or auto-rotate a registered pane even if an idle session appears there",async()=>{
  const live={...snap,agents:[{...herdrView("p","codex"),id:"coord",status:"idle" as const}]};
  const runtime=createCoordinatorRotationRuntime({getSnapshot:()=>live} as CoordinatorRotationRuntimeDeps);
  expect(runtime.checkRotations(live,100)).toEqual([]);
  await expect(runtime.rotate(ws.id)).rejects.toMatchObject({status:409});
});

it("retires old alerts silently and keeps worker approvals",async()=>{
  const reg=new Registry(":memory:");
  try {
    const send=vi.fn(async()=>({stdout:"",stderr:""}));
    const dispatcher=new NotificationDispatcher({store:reg.notifications,platform:"darwin",execFileImpl:send,
      env:{AM_MACOS_NOTIFICATIONS:"1",AM_PUSH_COOLDOWN_MS:"0"},uiBaseUrl:"http://127.0.0.1:7777"});
    await dispatcher.syncNow({...snap,workstreams:[legacy]},undefined,1);
    expect(send).toHaveBeenCalledOnce();
    await dispatcher.syncNow(snap,undefined,2);
    expect(reg.notifications.activeEpisodeCount()).toBe(0);
    expect(send).toHaveBeenCalledOnce();
    const blocked={...herdrView("p","codex"),id:"coord",status:"blocked" as const};
    await dispatcher.syncNow({...snap,agents:[blocked,worker]},undefined,3);
    expect(send).toHaveBeenCalledTimes(2);
    expect(reg.notifications.listActive("macos").map(row=>row.kind)).toEqual(["worker_blocked"]);
  } finally {reg.close();}
});

it("uses server dispatch guidance in hooks and Main handoffs",()=>{
  const header=formatHookContextHeader({workstream:ws,workerRouting:ws.workerRouting,isMain:true,coordinator:{pane:"stale"}});
  expect(header).toContain("dispatch=server");
  expect(header).not.toContain("coord=");
  const {handoff}=buildMainHandoff({workstream:ws,coordinator:{title:"old",status:"stopped",paneId:"p"},
    main:null,rootFinding:null,ideas:[],todos:[],workers:[],recentTurns:[],now:10});
  expect(handoff).toContain("Server dispatch");
  expect(handoff).not.toMatch(/coordinator/i);
});
