// Antigravity Desktop and CLI both support hooks. Only the Desktop app's
// language server may attest a completed tool, never a worker shell.
import { constants, openSync, closeSync, fstatSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Socket } from "node:net";
import { clientPid } from "./claudePeer.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run=promisify(execFile);
const app="/Applications/Antigravity.app/Contents/";
const options={timeout:1200,maxBuffer:128*1024,encoding:"utf8" as const};
export function agyId(thread:string) {
  return /^agy:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(thread) ? thread.slice(4) : null;
}
function base(){return join(homedir(),".gemini","antigravity");}
function transcript(id:string){return join(base(),"brain",id,".system_generated/logs/transcript_full.jsonl");}
export function agySession(thread:string) {
  const id=agyId(thread);
  if(!id) return false;
  try {
    const file=join(base(),"conversation_summaries.db");
    if(realpathSync(file)!==file) return false;
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      db.exec("PRAGMA trusted_schema=OFF");
      const rows=db.prepare(`SELECT source,killed,nesting_depth,parent_conversation_id
        FROM conversation_summaries WHERE conversation_id=? LIMIT 2`).all(id);
      const row=rows[0];
      return rows.length===1 && row?.source==="" && row.killed===0 && row.nesting_depth===0 &&
        (row.parent_conversation_id==="" || row.parent_conversation_id===null);
    } finally {db.close();}
  } catch {return false;}
}

async function parent(pid:number){
  if(!Number.isSafeInteger(pid)||pid<=1)throw Error("No process");
  const {stdout}=await run("/bin/ps",["-ww","-p",String(pid),"-o","ppid=,comm="],options);
  const m=/^(\d+)\s+([^\r\n]+)$/.exec(stdout.trim());
  if(!m)throw Error("No process");
  return {pid:Number(m[1]),path:m[2]!};
}

export async function hookAncestor(pid:number,info=parent){
  const hook=await info(pid);
  if(!hook.path.endsWith("/node")) return false;
  const server=await info(hook.pid);
  return server.path===app+"Resources/bin/language_server" &&
    (await info(server.pid)).path===app+"MacOS/Antigravity";
}

export async function agyPeer(socket:Socket) {
  const client=socket.remotePort,server=socket.localPort;
  if(process.platform!=="darwin" || !client || !server || socket.remoteAddress!=="127.0.0.1" ||
    socket.localAddress!=="127.0.0.1" || socket.destroyed) return false;
  try {
    const {stdout}=await run("/usr/sbin/lsof",["-nP","-a","-iTCP:"+client,"-sTCP:ESTABLISHED","-Fpn"],options);
    const pid=clientPid(stdout,client,server);
    return !!pid && await hookAncestor(pid) && !socket.destroyed;
  }catch{return false;}
}

// Never open a path supplied by a hook. A native transcript contains the
// command and its adjacent completion but omits the hook's tool call ID.
export function nativeTail(file:string,limit=1024*1024){
  if(realpathSync(file)!==file) return null;
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const s=fstatSync(fd);
    if(!s.isFile()||s.uid!==process.getuid?.()||s.nlink!==1)return null;
    const n=Math.min(s.size,limit);
    const data=Buffer.alloc(n);
    if(readSync(fd,data,0,n,s.size-n)!==n)return null;
    const after=fstatSync(fd);
    if(s.size!==after.size||s.mtimeMs!==after.mtimeMs)return null;
    const lines=data.toString().split("\n");
    if(n<s.size)lines.shift();
    if(lines.pop()!=="")return null;
    return lines.filter(Boolean).map(line=>JSON.parse(line));
  }finally{closeSync(fd);}
}

export function agyProof(thread:string,raw:string,marker:string,issued:number){
  const id=agyId(thread);
  if(!id || !agySession(thread)) throw Error("Invalid Desktop conversation");
  const paths=["~/.gemini/config/plugins/agent-manager/skills/agent-manager/idea_request.py",
    join(import.meta.dirname,"../plugin/skills/agent-manager/idea_request.py")];
  const commands=paths.map(path=>"python3 -I -B "+path+" --agy "+id+" '"+raw+"'");
  const output="Command exited with code 0.\n\nCommand output:\n"+marker;
  let observed:{command:string;call:string}|null=null;
  return {
    accept(input:unknown) {
      if(!input || typeof input!=="object" || observed)return false;
      const h=input as Record<string,unknown>;
      if(h.conversationId!==id || h.rootConversationId!==id || h.transcriptPath!==transcript(id) ||
        h.result!==output || typeof h.command!=="string" || !commands.includes(h.command) ||
        typeof h.call!=="string" || !/^[a-zA-Z0-9_-]{1,160}$/.test(h.call)) return false;
      observed={command:h.command,call:h.call};
      return true;
    },
    verify(now:number){
      if(!observed || !agySession(thread))return null;
      try {
        const rows=nativeTail(transcript(id));
        if(!rows)return null;
        const results=rows.filter(r=>r.type==="GENERIC" && typeof r.content==="string" && r.content.replace(/\r?\n$/,"").endsWith("\n"+output));
        const end=results[0], start=rows[rows.indexOf(end)-1];
        // Tool creation precedes permission and command execution. Desktop
        // records completion to whole seconds in the native output envelope.
        const completed=Date.parse(/^Created At: [^\r\n]+\nCompleted At: ([^\r\n]+)\n/.exec(end?.content)?.[1]??"");
        if(results.length!==1 || !start || start.type!=="PLANNER_RESPONSE" ||
            ![start,end].every(r=>r.source==="MODEL" && r.status==="DONE") ||
            !Number.isSafeInteger(start.step_index) || start.step_index+1!==end.step_index ||
            !Array.isArray(start.tool_calls) || start.tool_calls.length!==1 ||
            start.tool_calls[0].name!=="run_command" || start.tool_calls[0].args?.CommandLine!==observed.command ||
            end.exit_code!==0 || !(issued-1000<=completed && completed<=now))return null;
        return {turnId:id+":"+start.step_index,itemId:observed.call};
      }catch{return null;}
    }
  };
}
