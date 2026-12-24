import {expect,it} from "vitest";
import {approvalText} from "../server/mergeApproval.ts";

const approve="approve #17 ab1234567890abcd",stamp="2026-12-24T08:27:38.150Z";
// Shape written by Claude Desktop for a message typed while a turn runs.
const typed={type:"queued_command",prompt:approve,commandMode:"prompt",origin:{kind:"human"},timestamp:stamp,humanTurn:true};
const row={type:"attachment",attachment:typed,sessionId:"x",entrypoint:"claude-desktop",userType:"external",
  isSidechain:false,timestamp:stamp,uuid:"msg"};

it("reads a reply the user typed while Claude was working",()=>{
  expect(approvalText(row,"claude","x")).toEqual({text:approve,at:Date.parse(stamp),id:"msg"});
});

it("rejects the same text from another session, a notice, a hook or a subagent",()=>{
  for(const patch of [
    {origin:{kind:"peer"},isMeta:true,humanTurn:undefined},
    {origin:{kind:"peer"}},
    {origin:{kind:"task-notification"},commandMode:"task-notification",humanTurn:undefined},
    {origin:undefined},{humanTurn:undefined},{isMeta:true},{commandMode:"bash"},
    {type:"hook_additional_context"},{prompt:[{type:"text",text:approve}]},
  ])expect(approvalText({...row,attachment:{...typed,...patch}},"claude","x")).toBeUndefined();
  for(const patch of [{sessionId:"y"},{entrypoint:"cli"},{isSidechain:true},{userType:"internal"},{type:"queue-operation"},{attachment:undefined},
    {isMeta:true},{toolUseResult:{}},{origin:{kind:"peer"}}])
    expect(approvalText({...row,...patch},"claude","x")).toBeUndefined();
});
