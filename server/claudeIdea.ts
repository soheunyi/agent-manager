// The HTTP handler verifies the Desktop process before requesting evidence. Neither
// an environment variable, a title, a worker session nor a pasted marker suffices.
import { constants, openSync, closeSync, fstatSync, readSync, realpathSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const claudeConfig=()=>process.env.CLAUDE_CONFIG_DIR || join(homedir(),".claude");
const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const claudeHost=(id:string)=>id.startsWith("local_") && uuid.test(id.slice(6));

function read(file:string, limit:number, tail=false) {
  if(realpathSync(file)!==file) throw Error("Ambiguous Desktop path");
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=fstatSync(fd);
    if(!s.isFile() || s.uid!==process.getuid?.() || s.nlink!==1 || (!tail && s.size>limit))
      throw Error("Invalid Desktop record");
    const n=Math.min(limit,s.size);
    const buf=Buffer.alloc(n);
    if(readSync(fd,buf,0,n,s.size-n)!==n) throw Error("Incomplete Desktop record");
    const text=buf.toString();
    return n<s.size ? text.slice(text.indexOf("\n")+1) : text;
  } finally { closeSync(fd); }
}

function children(dir:string) {
  return readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>join(dir,e.name));
}

export function claudeSession(host:string,root=join(homedir(),"Library","Application Support","Claude","claude-code-sessions")) {
  if(!claudeHost(host)) return null;
  try {
    const files=children(root).flatMap(children).flatMap(d=>
      readdirSync(d).includes(host+".json") ? [join(d,host+".json")] : []);
    if(files.length!==1) return null;
    const record=JSON.parse(read(files[0]!,1024*1024));
    if(record.sessionId!==host || record.isArchived || typeof record.cliSessionId!=="string" ||
        !uuid.test(record.cliSessionId) || typeof record.cwd!=="string" || !record.cwd.startsWith("/")) return null;
    return {id:record.cliSessionId as string};
  } catch { return null; }
}

// Desktop may have opened the session from a symlink or another worktree.
// Resolve by the exact CLI id, never by a guessed cwd or most recent log.
export function claudeProofSource(host:string) {
  try {
    const session=claudeSession(host);
    if(!session) return null;
    const projects=join(realpathSync(claudeConfig()),"projects");
    const name=session.id+".jsonl";
    const paths=children(projects).filter(d=>readdirSync(d).includes(name)).map(d=>join(d,name));
    if(paths.length!==1) return null;
    const path=paths[0]!;
    read(path,1,true);
    return {...session,path};
  } catch { return null; }
}

export function bashReceipt(path:string, session:string, commands:readonly string[], marker:string, issued:number, now:number) {
  try { return parseReceipt(read(path,1024*1024,true),session,commands,marker,issued,now); }
  catch { return null; } // No evidence yet. Only the original challenge can be retried.
}

function parseReceipt(text:string,session:string,commands:readonly string[],marker:string,issued:number,now:number) {
  if(!text.endsWith("\n")) return null;
  const events=text.trimEnd().split("\n").filter(Boolean).map(line=>JSON.parse(line));
  const native=(e:typeof events[number])=>e.sessionId===session && e.isSidechain===false &&
    e.entrypoint==="claude-desktop" && e.userType==="external" &&
    Array.isArray(e.message?.content) && e.message.content.length===1;
  const hits=events.filter(e=>e.type==="user" && typeof e.toolUseResult?.stdout==="string" &&
    e.toolUseResult.stdout.includes(marker));
  if(hits.length!==1) return null;
  const result=hits[0];
  if(!native(result) || !result.uuid || !result.parentUuid || result.parentUuid!==result.sourceToolAssistantUUID ||
      result.toolUseResult.interrupted!==false || result.toolUseResult.stderr ||
      result.toolUseResult.stdout.trimEnd()!==marker) return null;
  const reply=result.message.content[0];
  if(reply.type!=="tool_result" || reply.is_error!==false || typeof reply.content!=="string" || reply.content.trimEnd()!==marker) return null;
  const parents=events.filter(e=>e.uuid===result.parentUuid);
  const parent=parents[0];
  if(parents.length!==1 || !native(parent) || parent.type!=="assistant" ||
      events.indexOf(parent)>=events.indexOf(result)) return null;
  const call=parent.message.content[0];
  if(call.type!=="tool_use" || call.name!=="Bash" || !call.id || call.id!==reply.tool_use_id ||
      !commands.includes(call.input?.command) || call.input.run_in_background) return null;
  const start=Date.parse(parent.timestamp), end=Date.parse(result.timestamp);
  // Claude timestamps the request before permission UI. Only the proposal
  // can predate the challenge by minutes. The fresh nonce still expires in 15s.
  if(!(issued-10*60*1000<=start && start<=issued && issued<=end && end<=now)) return null;
  return {turnId:parent.uuid as string,itemId:result.uuid as string};
}

export function desktopProcess(pid:number,host:string,session:string,start?:string) {
  try {
    const path=join(realpathSync(claudeConfig()),"sessions",String(pid)+".json");
    const peer=JSON.parse(read(path,1024*1024));
    return peer.pid===pid && peer.hostSessionId===host && peer.sessionId===session &&
      peer.entrypoint==="claude-desktop" && peer.kind==="interactive" &&
      (start===undefined || (start!=="" && peer.procStart===start));
  } catch {return false;}
}
