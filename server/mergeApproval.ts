// A task request, tool call, forwarded inbox entry or reviewer text cannot
// approve a merge. Only one literal user reply to the owning chat's challenge.
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agyId, agySession, nativeTail } from "./agyIdea.ts";
import { claudeHost, claudeProofSource } from "./claudeIdea.ts";
import { primaryIdeaThread } from "./localIdeaProfile.ts";

function codexLog(thread:string) {
  if(!primaryIdeaThread(thread))return null;
  const home=join(homedir(),".codex");
  const db=new DatabaseSync(join(home,"state_5.sqlite"),{readOnly:true});
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const path=db.prepare("SELECT rollout_path FROM threads WHERE id=?").get(thread)?.rollout_path;
    return typeof path==="string" && path.startsWith(join(home,"sessions")+sep) &&
      basename(path).endsWith("-"+thread+".jsonl") ? path : null;
  } finally {db.close();}
}

// Claude Desktop can put its own notice before a typed message. It then stores exactly two text parts:
// one or more complete notices, then the user's words. Every other list is refused, because its parts
// do not show which words the user typed.
const NOTICES=/^(?:<system-reminder>\n(?:(?!<\/?system-reminder)[\s\S])*\n<\/system-reminder>\n)+\n$/;
function claudeTyped(content:unknown):string|undefined{
  if(typeof content==="string")return content;
  if(!Array.isArray(content) || content.length!==2 ||
     !content.every(part=>part?.type==="text" && typeof part.text==="string"))return;
  const [notice,typed]=content.map(part=>part.text as string);
  if(NOTICES.test(notice!) && !/<\/?system-reminder/.test(typed!))return typed;
}

export function approvalText(event:Record<string,any>,provider:"agy"|"claude"|"codex",session:string){
  if(provider==="agy"){
    if(event.type!=="USER_INPUT" || event.source!=="USER_EXPLICIT" || event.status!=="DONE" ||
       typeof event.content!=="string")return;
    const input=/^<USER_REQUEST>\r?\n([^\r\n<>]+)\r?\n<\/USER_REQUEST>(?:\r?\n|$)/.exec(event.content);
    if(input && !event.content.slice(input[0].length).includes("<USER_REQUEST>"))
      return {text:input[1]!,at:Date.parse(event.created_at),id:String(event.step_index)};
    return;
  }
  if(provider==="claude"){
    const said=claudeTyped(event.message?.content);
    if(event.type==="user" && event.message?.role==="user" && event.sessionId===session &&
       event.entrypoint==="claude-desktop" && event.isSidechain===false && event.userType==="external" &&
       event.origin?.kind==="human" && !event.isMeta && !event.toolUseResult && said!==undefined)
      return {text:said,at:Date.parse(event.timestamp),id:event.uuid};
    // A message typed while Claude is working is stored only as this attachment. Messages from other
    // sessions and task notices use the same shape with another origin and without humanTurn.
    const typed=event.attachment;
    if(event.type==="attachment" && typed?.type==="queued_command" && event.sessionId===session &&
       event.entrypoint==="claude-desktop" && event.isSidechain===false && event.userType==="external" &&
       typed.origin?.kind==="human" && typed.humanTurn===true && typed.commandMode==="prompt" &&
       !typed.isMeta && !event.isMeta && !event.toolUseResult && (!event.origin || event.origin.kind==="human") &&
       typeof typed.prompt==="string")
      return {text:typed.prompt,at:Date.parse(event.timestamp),id:event.uuid};
    return;
  }
  const p=event.payload;
  const m=p?.internal_chat_message_metadata_passthrough;
  if(event.type==="response_item" && p?.type==="message" && p.role==="user" &&
     m?.content_item_kinds?.length===1 && m.content_item_kinds[0]==="user.text" &&
     m.content_item_metadata?.[0]?.provenance?.type==="user" &&
     p.content?.length===1 && p.content[0]?.type==="input_text" && typeof p.content[0].text==="string")
    return {text:p.content[0].text,at:Date.parse(event.timestamp),id:p.id};
}

// Exact words only, no case folding. The Korean pair stays valid for challenges
// issued before the English notice.
const APPROVE=new Set(["approve","승인"]), DENY=new Set(["decline","거절"]);

export function approvalEvidence(thread:string,pr:number,nonce:string,issued:number,now=Date.now()){
  if(!Number.isSafeInteger(pr)||pr<1||!/^[a-f0-9]{16}$/.test(nonce)||!Number.isSafeInteger(issued)||issued<=0)return null;
  try{
    const id=agyId(thread);
    const claude=claudeHost(thread)?claudeProofSource(thread):null;
    const path=id && agySession(thread)?join(homedir(),".gemini","antigravity","brain",id,
      ".system_generated/logs/transcript_full.jsonl"):claude?.path??(!id&&!claudeHost(thread)?codexLog(thread):null);
    if(!path)return null;
    const rows=nativeTail(path,8*1024*1024);
    if(!rows)return null;
    const suffix=" #"+pr+" "+nonce;
    for(let i=rows.length-1;i>=0;i--){
      const entry=approvalText(rows[i],id?"agy":claude?"claude":"codex",claude?.id??thread);
      if(!entry || !entry.id || !(issued<=entry.at && entry.at<=now))continue;
      const text=entry.text.trim();
      const word=text.endsWith(suffix)?text.slice(0,-suffix.length):"";
      if(APPROVE.has(word) || DENY.has(word))
        return {decision:APPROVE.has(word)?"approved":"denied",at:entry.at,id:entry.id};
    }
  }catch{/* Evidence unavailable. Never infer an approval. */}
  return null;
}
