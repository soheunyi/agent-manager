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

// Codex logs text that Agent Manager types into a chat as the user's own, so such a line must never be typed there.
export function isAnswerLine(text:string){
  const line=/^(\S+) #\d+ [a-f0-9]{16}$/.exec(text.trim());
  return !!line && (APPROVE.has(line[1]!) || DENY.has(line[1]!));
}

// `binding` is the stored ID of this link (mainBinding.ts). Without it only `since` can tell whether Main changed.
export interface MainChat {workstream:string;agent:string;threadId:string;since:number;binding?:string|null}

// The registry stores no time for a change of Main. This process is its only writer, so temporary triggers on
// that connection record when the current binding began. Nothing is stored: after a restart the watch starts
// again. mainBinding.ts keeps the proof that lasts across a restart.
export function watchMain(db:DatabaseSync,workstream:string,verify:(ws:string,agent:string,thread:string)=>boolean):()=>MainChat|null{
  // Rounded up, so a challenge in the same millisecond as the change never counts.
  const now="CAST(unixepoch('now','subsec')*1000 AS INTEGER)+1";
  const watch=(name:string,event:string,when:string,ids:string)=>`CREATE TEMP TRIGGER IF NOT EXISTS main_since_${name}
    AFTER ${event} WHEN ${when} BEGIN UPDATE main_since SET at=${now} WHERE workstream IN (${ids}); END;`;
  const led="SELECT id FROM workstreams WHERE main_agent_id IN (OLD.id,NEW.id)";
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS main_since(workstream TEXT PRIMARY KEY, at INTEGER NOT NULL);
    ${watch("main","UPDATE OF id,main_agent_id ON main.workstreams",
      "OLD.id IS NOT NEW.id OR OLD.main_agent_id IS NOT NEW.main_agent_id","OLD.id,NEW.id")}
    ${watch("new","INSERT ON main.workstreams","1","NEW.id")}
    ${watch("chat","UPDATE OF id,source,external_id,kind,ended_at,role,parent_id ON main.agents",
      `OLD.id IS NOT NEW.id OR OLD.source IS NOT NEW.source OR OLD.external_id IS NOT NEW.external_id OR OLD.kind IS NOT NEW.kind
       OR OLD.ended_at IS NOT NEW.ended_at OR OLD.role IS NOT NEW.role OR OLD.parent_id IS NOT NEW.parent_id`,led)}
    ${watch("rejoin","INSERT ON main.agents","1","SELECT id FROM workstreams WHERE main_agent_id=NEW.id")}`);
  db.prepare(`INSERT OR IGNORE INTO temp.main_since VALUES(?,${now})`).run(workstream);
  // The triggers do not see another connection. Any commit from one starts a new watch.
  const commits=()=>db.prepare("PRAGMA data_version").get()?.data_version;
  let seen=commits();
  return ()=>{
    const version=commits();
    if(version!==seen){
      db.prepare(`UPDATE temp.main_since SET at=${now} WHERE workstream=?`).run(workstream);
      seen=version;
    }
    const row=db.prepare(`SELECT a.id AS agent,a.source,a.external_id AS thread,s.at AS since
      FROM main.workstreams w JOIN main.agents a ON a.id=w.main_agent_id
      JOIN main.workstream_threads t ON t.agent_id=a.id AND t.workstream_id=w.id
      JOIN temp.main_since s ON s.workstream=w.id WHERE w.id=? AND a.ended_at IS NULL`).get(workstream) as
      {agent:string;source:string;thread:string|null;since:number}|undefined;
    if(!row?.thread || !verify(workstream,row.agent,row.thread))return null;
    return {workstream,agent:row.agent,threadId:row.source==="agy-app"?"agy:"+row.thread:row.thread,since:row.since};
  };
}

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
