// A stored mainException notice persists across a registry restart without duplicate delivery.
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {ActionContext} from "../server/actions.ts";
import {initializeMainExceptions,mainException} from "../server/mainExceptions.ts";
import {Registry} from "../server/registry.ts";
import {view} from "./helpers.ts";

const NONCE="ab1234567890abcd",APPROVE="approve #17 "+NONCE;
let home:string,registry:Registry,ws:string,mainId:string;

beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"am-main-restart-")));
  registry=new Registry(join(home,"registry.db"));
  const rows=registry.reconcile([view({key:"codex-app:main",source:"codex-app",kind:"codex"})],1,true);
  mainId=rows.get("codex-app:main")!.id;
  ws=registry.createWorkstream("Agent Manager",mainId).id;
  initializeMainExceptions(registry.getDatabase());
});
afterEach(()=>{registry.close();rmSync(home,{recursive:true,force:true});});

it("stores a question once for each code, also after a restart",async()=>{
  const send=(nonce=NONCE)=>{
    const main=view({key:"codex-app:main",source:"codex-app",kind:"codex",app:{id:"main",model:null}});
    const ctx={registry,agents:[{...main,id:mainId}],parentOf:new Map(),now:()=>100,prompt:vi.fn(),queueCodexNotice:vi.fn(async()=>{}),
      isCodexTurnInProgress:()=>false} as unknown as ActionContext;
    return mainException(ctx,{workstream:ws,permits:()=>true},{kind:"merge-approval",pr:17,nonce,text:"Reason. ‘"+APPROVE+"’"});
  };
  expect(await send()).toMatchObject({status:"recorded"});
  registry.close();
  registry=new Registry(join(home,"registry.db"));
  expect(await send()).toMatchObject({status:"recorded"});
  expect(registry.inbox(mainId).map(m=>m.text)).toEqual(["[Agent Manager] Reason. ‘"+APPROVE+"’"]);
  await send("c".repeat(16));
  expect(registry.inbox(mainId)).toHaveLength(2);
  await expect(send("short")).rejects.toThrow("Invalid exception reference");
});
