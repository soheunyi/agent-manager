import {execFile} from "node:child_process";
import {homedir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {promisify} from "node:util";
import type {ActionContext} from "./actions.ts";
import {existsSync,constants} from "node:fs";
import {open,realpath} from "node:fs/promises";
import {zstdDecompress} from "node:zlib";
import {codexWakes,queueCodexNotice,queueWithReceipt} from "./desktopNotice.ts";

const run=promisify(execFile);
const uuid=/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Never open a chat with another pending submission. The CLI proxy may see
// notLoaded even when Desktop owns a turn. Never resume on the proxy.
export function onlyNotice(thread:string,id:string) {
  const db=new DatabaseSync(join(homedir(),".codex","queue_1.sqlite"),{readOnly:true});
  try {
    db.exec("pragma trusted_schema=off");
    const rows=db.prepare("select id from queued_items where thread_id=? limit 2").all(thread);
    return rows.length===1 && rows[0]?.id===id;
  } finally { db.close(); }
}

/** Every submission waiting in Codex for this thread. */
export function waitingSubmissions(thread:string):string[] {
  const db=new DatabaseSync(join(homedir(),".codex","queue_1.sqlite"),{readOnly:true});
  try {
    db.exec("pragma trusted_schema=off");
    return db.prepare("select id from queued_items where thread_id=? limit 50").all(thread).map(r=>String(r.id));
  } finally { db.close(); }
}

// Older Desktop threads may have a compressed rollout at the indexed
// path plus .zst. Only inspect it when no current plaintext file exists.
export async function completedTurn(thread:string){
  try { return await readCompletedTurn(thread); }
  catch { return false; }
}

async function readCompletedTurn(thread:string){
  const {desktopTurnPath,recentDesktopTurn,lastTurnBoundary}=await import("./desktopTrial.ts");
  const path=desktopTurnPath(thread);
  if(!path)return false;
  if(existsSync(path))return recentDesktopTurn(thread)==="complete";
  const archive=path+".zst";
  if(await realpath(archive)!==archive)return false;
  const fd=await open(archive,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=await fd.stat();
    if(!st.isFile() || st.uid!==process.getuid?.() || st.nlink!==1 || st.size>16*1024*1024)return false;
    const data=await promisify(zstdDecompress)(await fd.readFile(),{maxOutputLength:64*1024*1024});
    if(data.at(-1)!==10 || existsSync(path) || desktopTurnPath(thread)!==path)return false;
    const limit=16*1024*1024;
    return lastTurnBoundary(data.subarray(-limit),data.length<=limit)==="complete";
  } finally {await fd.close();}
}

// The wake link makes Desktop resume the chat and run its queued notice without showing a window. The
// plain codex://threads/<id> link shows the chat, which must never happen while the user works elsewhere.
// Any link would launch a closed app, so without a running one the notice stays queued.
async function wakeLink(thread:string):Promise<boolean>{
  const {stdout}=await run("/usr/bin/lsappinfo",["find","bundleid=com.openai.codex"],{timeout:3000});
  if(!stdout.includes("ASN:"))return false;
  await run("/usr/bin/open",["-g","codex://threads/wake/"+thread],{timeout:3000});
  return true;
}

const desktop={
  queue:(thread:string,message:number)=>queueWithReceipt(thread,message),
  idle:completedTurn,
  sole:onlyNotice,
  open:async(thread:string):Promise<unknown>=>wakeLink(thread),
};

// Only sends between Main and a current enrolled Idea, in either direction, opt into this fallback.
// The inbox remains authoritative. The wake link sends no additional input.
export function ideaWake(ctx:ActionContext,from:string,to:string,thread:string,io=desktop){
  if(!uuid.test(thread) || !ctx.workerRouting || !ctx.queueCodexNotice)return;
  if(io===desktop && ctx.queueCodexNotice!==queueCodexNotice)return;
  const streams=ctx.workstreams?.filter(w=>(w.mainId===from && w.threadIds.includes(to)) ||
    (w.mainId===to && w.threadIds.includes(from)));
  const ws=streams?.[0];
  if(!ws || streams?.length!==1 || to===from)return;
  const toMain=ws.mainId===to;
  const owner=()=>{
    if(ctx.registry.getWorkstream(ws.id)?.main_agent_id!==(toMain?to:from))return;
    const route=ctx.workerRouting?.(ws);
    if(route?.mode!=="server" || route.state!=="active")return;
    // The enrolled binding names the Idea's thread. Main is identified by the workstream itself.
    return route.eligibleIdeas.find(b=>toMain ? b.agent===from : b.agent===to && b.thread===thread);
  };
  const initial=owner();
  if(!initial)return;
  const {idea,generation}=initial;
  return async (id:string,message:number)=>{
    const receipt=await io.queue(id,message);
    if(!receipt || id!==thread || receipt.threadId!==thread)return;
    try {
      if(!await io.idle(thread))return;
      const current=owner();
      if(!current || current.idea!==idea || current.generation!==generation)return;
      const inbox=ctx.registry.inbox(to);
      if(inbox.length!==1 || inbox[0]?.id!==message || inbox[0].from_agent_id!==from)return;
      if(ctx.isCodexTurnInProgress?.(thread) || !io.sole(thread,receipt.queuedSubmissionId))return;
      await io.open(thread);
    } catch {
      // A durable wake already exists. Never requeue on an uncertain open.
      console.warn("Could not confirm Codex chat activation for inbox",message);
    }
  };
}

/**
 * Asks Codex Desktop to run a notice that waits in a closed chat, which does not run its queue by itself. Used for a
 * message the user sent from the web page, where the user chose the chat, and for unread mail of a linked chat
 * (unreadWake.ts). No enrollment is needed, and older unread messages do not stop it: one inbox read takes them all. Resuming the chat runs everything that waits in it, so it is left alone when
 * anything there is not a notice from this server. Returns true when the wake link was sent.
 */
export async function wakeForUser(ctx:ActionContext,thread:string,message:number):Promise<boolean>{
  if(!uuid.test(thread))return false;
  try {
    if(!await completedTurn(thread))return false;
    const ours=await codexWakes.submissionsFor(thread);
    const waiting=waitingSubmissions(thread);
    if(waiting.length===0 || !waiting.every(id=>ours.has(id)))return false;
    if(ctx.isCodexTurnInProgress?.(thread) || ctx.registry.message(message)?.read_at!=null)return false;
    return await wakeLink(thread);
  } catch {
    // The notice stays queued. Never requeue on an uncertain open.
    console.warn("Could not confirm Codex chat activation for inbox",message);
    return false;
  }
}
