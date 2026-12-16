import { localCodexSession } from "../server/codexThreads.ts";
import { expect, it, vi } from "vitest";
import type { HerdrAgent } from "../server/herdr.ts";
import { herdrAgentToView } from "../server/snapshot.ts";
import { trackCodexLaunch, withCodexLaunch } from "../server/dispatch/codexLaunch.ts";
import { codexFrame } from "../server/codexWorkerAccounts/probe.ts";

it("requires the named resume, account rollout and the same PID without inventing a Herdr session",async()=>{
  const row={pane_id:"p",agent:"codex",name:"trial"} as HerdrAgent;
  const proc={pid:10,name:"codex",argv:["codex","resume","other"]};
  const inspect=async()=>({pane_id:"p",foreground_processes:[proc]});
  const owns=vi.fn(async()=>false);
  const read=async()=>localCodexSession(herdrAgentToView(await withCodexLaunch(row,inspect,owns)));
  trackCodexLaunch("p","trial",{key:"second",home:"/second",session:"prepared"});
  expect(await read()).toBeNull();
  expect(owns).not.toHaveBeenCalled();
  proc.argv[2]="prepared";
  expect(await read()).toBeNull();
  expect(owns).toHaveBeenCalledWith(10,"/second","prepared");
  owns.mockResolvedValueOnce(true);
  expect(await read()).toBe("prepared");
  proc.pid++;
  expect(await read()).toBeNull();
  row.agent_session={value:"other",source:"herdr:codex"};
  expect(await read()).toBe("other");
  proc.pid--;
  row.agent_session=null;
  expect(await read()).toBeNull();
});

it("accepts only the final completed response for this attempt and thread",()=>{
  const user={type:"userMessage",content:[{type:"text",text:"First line AM-RESULT x followed by a space"}]};
  const answer={type:"agentMessage",text:"AM-RESULT x OK\n210\nAM-END",phase:"final_answer"};
  const turn={status:"completed",items:[user,answer]};
  const read=()=>codexFrame({id:"test",turns:[turn]},"test","x");
  expect(read()?.result).toBe("210");
  turn.status="interrupted";
  expect(read()).toBeNull();
  turn.status="completed";
  answer.phase="commentary";
  expect(read()).toBeNull();
  answer.phase="final_answer";
  expect(codexFrame({id:"other",turns:[turn]},"test","x")).toBeNull();
  user.content[0]!.text="unrelated";
  expect(read()).toBeNull();
});

import { Registry } from "../server/registry.ts";
import { resolveLiveHerdrPaneSession } from "../server/routerActions.ts";

it("keeps the verified primary launch through registry and live resolution before title update",async()=>{
  const pane="primary-pane", name="trial-primary", session="primary-id";
  const row={pane_id:pane,agent:"codex",name} as HerdrAgent;
  const proc={pid:20,name:"codex",argv:["codex","resume",session]};
  const names=new Map([[session,"worker-prepared"],["other",name]]);
  trackCodexLaunch(pane,name,{key:"primary",home:"/primary",session});
  const pinned=await withCodexLaunch(row,async()=>({pane_id:pane,foreground_processes:[proc]}),async()=>true);
  const db=new Registry(":memory:");
  try {
    for (const title of [undefined,name]) {
      const raw={...pinned,terminal_title_stripped:title};
      const v=herdrAgentToView(raw);
      const rows=db.reconcile([v],Date.now(),true,{codexNames:names});
      expect(rows.get(v.key)?.agent_session).toBe(session);
      expect(resolveLiveHerdrPaneSession(pane,[raw],names).sessionId).toBe(session);
      expect(resolveLiveHerdrPaneSession(pane,[raw,{...raw,pane_id:"twin"}],names).sessionId).toBeNull();
    }
    expect(resolveLiveHerdrPaneSession(pane,[{...pinned,name:"changed"}],names).sessionId).toBeNull();
  } finally { db.close(); }
});
