import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {approvalEvidence} from "../server/mergeApproval.ts";

const nonce="ab1234567890abcd", suffix=" #17 "+nonce;
const thread="primary",stamp="2026-12-16T01:02:03.500Z",now=Date.parse(stamp),issued=now-1000;
const codex=(text:string)=>({type:"response_item",timestamp:stamp,
  payload:{type:"message",role:"user",id:"msg_1",content:[{type:"input_text",text}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:["user.text"],content_item_metadata:[{provenance:{type:"user"}}]}}});
let home:string,file:string;
beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"am-merge-en-")));
  vi.stubEnv("HOME",home);vi.stubEnv("CODEX_HOME",undefined);
  mkdirSync(join(home,".codex/sessions"),{recursive:true});
  file=join(home,".codex/sessions/rollout-primary.jsonl");
  const db=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  db.exec("create table threads(id,originator,archived,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id)");
  db.prepare("insert into threads values('primary','Codex Desktop',0,'user',?)").run(file);
  db.close();
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
const answer=(text:string)=>{
  writeFileSync(file,JSON.stringify(codex(text))+"\n");
  return approvalEvidence(thread,17,nonce,issued,now)?.decision??null;
};

it("accepts the exact English approve and decline lines",()=>{
  expect(answer("approve"+suffix)).toBe("approved");
  expect(answer("decline"+suffix)).toBe("denied");
  expect(answer("  approve"+suffix+"\n")).toBe("approved");
});

it("keeps the Korean lines valid for earlier challenges",()=>{
  expect(answer("승인"+suffix)).toBe("approved");
  expect(answer("거절"+suffix)).toBe("denied");
});

it("rejects near misses instead of guessing",()=>{
  for(const text of ["Approve"+suffix,"approved"+suffix,"approve "+suffix,"yes"+suffix,
    "Quoted: approve"+suffix,"approve #18 "+nonce,"approve"+suffix+"0",suffix.trim(),"decline"])
    expect(answer(text)).toBeNull();
});
