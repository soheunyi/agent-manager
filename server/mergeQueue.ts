import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { IdeaBinding } from "./ideaCaller.ts";
import type { ReviewBinding } from "./reviewRuntime.ts";
import type { Inbox } from "./desktopTrial.ts";
import { approvalEvidence, type MainChat } from "./mergeApproval.ts";

const helper=fileURLToPath(new URL("../plugin/skills/agent-manager/pr_merge.py",import.meta.url));
interface MergeHost {
  current():boolean;
  lookup(idea:string):IdeaBinding|null;
  // The verified current Main of the bound workstream. The server alone selects it.
  main?():MainChat|null;
  // Puts one question in Main's inbox while this binding holds, once for each code. True when it is stored.
  ask?(binding:string,pr:number,nonce:string,text:string):Promise<boolean>;
  inbox:Inbox;
  issue(reason:string):void;
}

// This is a private child pipe. No HTTP body, worker or agent can supply
// approval evidence, select the merge branch or call the GitHub write.
export async function mergeFrame(binding:ReviewBinding,host:MergeHost,op:string,fields:Record<string,unknown>){
  const expected=fields.owner as IdeaBinding|undefined;
  const id=op==="owner"?fields.idea:expected?.idea;
  if(!host.current()||typeof id!=="string"||!id||id===binding.workstream)return {};
  const current=()=>{
    if(!host.current())return null;
    const b=host.lookup(id);
    if(!b || b.workstream!==binding.workstream || b.idea!==id)return null;
    if(expected && (b.agent!==expected.agent || b.generation!==expected.generation ||
      b.threadId!==expected.threadId || b.workstream!==expected.workstream))return null;
    return b;
  };
  const owner=current();
  if(!owner)return {};
  const linked=()=>{
    try{
      const m=host.main?.();
      return m && m.workstream===binding.workstream?m:null;
    }catch{return null;}
  };
  if(op==="owner")return fields.main===true?{...owner,main:linked()?.binding??""}:owner;
  const {pr,nonce,issued,head,text}=fields;
  if(!expected || typeof pr!=="number" || !Number.isSafeInteger(pr) || pr<1)return {};
  if(op==="approval" && typeof nonce==="string" && typeof issued==="number"){
    // An unusable Main never blocks the Idea chat. The merge pass names the binding its question was issued for, and
    // only that one can answer, also after a restart. A request without it relies on the time of the last change.
    const asked=typeof fields.main==="string"?fields.main:null;
    const main=()=>{
      const m=linked();
      return m && (asked===null?m.since<issued:!!asked && m.binding===asked)?m:null;
    };
    const lead=main();
    const own=approvalEvidence(owner.threadId,pr,nonce,issued);
    const said=lead && approvalEvidence(lead.threadId,pr,nonce,issued);
    if(!current())return {};
    const after=main();
    const same=lead && after && after.agent===lead.agent && after.threadId===lead.threadId &&
      (asked!==null || after.since===lead.since);
    const answers=[own,same?said:null];
    const answer=answers.find(a=>a?.decision==="denied")??answers.find(a=>a);
    if(answer)return answer;
    // Another verified Main leads now, so it needs a code of its own. Without one the old question stays.
    const now=asked===null?null:linked()?.binding;
    return now && now!==asked?{renew:true}:{};
  }
  if(op==="notice" && typeof head==="string" && /^[0-9a-f]{40}$/.test(head) &&
     typeof text==="string" && text.length<=1000){
    if(fields.main!==undefined){
      if(typeof fields.main!=="string" || !fields.main || typeof nonce!=="string" || !/^[a-f0-9]{16}$/.test(nonce) ||
         linked()?.binding!==fields.main)return {};
      return {ok:await host.ask?.(fields.main,pr,nonce,text)===true};
    }
    return {ok:await host.inbox(owner,{event:"pr-merge",pr,head,text},()=>!!current(),true)};
  }
  return {};
}

async function run(binding:ReviewBinding,host:MergeHost){
  if(!host.current())return;
  const child=spawn("python3",["-I","-B",helper],{stdio:["pipe","pipe","inherit"]});
  const exit=new Promise<number|null>(resolve=>{
    child.once("error",()=>resolve(null));
    child.once("close",code=>resolve(code));
  });
  child.stdin.on("error",()=>child.kill());
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
  const timer=setTimeout(()=>child.kill(),30*60_000);
  try{
    child.stdin.write(JSON.stringify(binding)+"\n");
    for await(const line of lines){
      if(!host.current()||line.length>8192)throw Error("Inactive merge writer");
      const {op,fields}=JSON.parse(line);
      const reply=await mergeFrame(binding,host,op,fields);
      if(!host.current())throw Error("Lost merge authority");
      child.stdin.write(JSON.stringify(reply)+"\n");
    }
    if(await exit!==0)throw Error("Merge pass interrupted");
  }finally{
    clearTimeout(timer);
    child.stdin.destroy();
    if(child.exitCode===null)child.kill();
    await exit;
  }
}

export function needsMain(op:string,verdict?:string):op is "deployment-request"|"dispute"{
  return op==="deployment-request" || (op==="dispute" && verdict==="clean");
}

export function mergeQueue(binding:ReviewBinding,host:MergeHost){
  let running=false;
  return (inventory:{limited:boolean;open:number})=>{
    if(inventory.limited || !inventory.open || running||!host.current())return;
    running=true;
    return run(binding,host).catch(()=>host.issue("merge-reconciliation")).finally(()=>{running=false;});
  };
}
