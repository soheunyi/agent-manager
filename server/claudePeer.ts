import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
import { claudeSession, desktopProcess } from "./claudeIdea.ts";

const run=promisify(execFile);
const root="/Applications/Claude.app/Contents/";
const binary=join(homedir(),"Library/Application Support/Claude/claude-code-fixed/");
const options={timeout:1200,maxBuffer:128*1024,encoding:"utf8" as const};

export function clientPid(list:string,client:number,server:number) {
  const expected="n127.0.0.1:"+client+"->127.0.0.1:"+server;
  const matches=new Set<number>();
  let pid=0;
  for (const line of list.split("\n")) {
    if (line.startsWith("p")) pid=Number(line.slice(1));
    if (line===expected) matches.add(pid);
  }
  return matches.size===1 ? [...matches][0] : undefined;
}

async function processInfo(pid:number) {
  if (!Number.isSafeInteger(pid) || pid<=1) throw Error("No Desktop ancestor");
  const {stdout}=await run("/bin/ps",["-ww","-p",String(pid),"-o","ppid=,comm="],options);
  const m=/^(\d+)\s+([^\r\n]+)$/.exec(stdout.trim());
  if (!m) throw Error("Process unavailable");
  return {parent:Number(m[1]),path:m[2]!};
}

export function matchesSessionArg(args:string,session:string) {
  const ids=Array.from(args.matchAll(/(?:^|\s)--(?:resume|session-id)(?:=|\s+)([^\s]+)/g));
  return ids.length===1 && ids[0]?.[1]===session;
}

async function processSession(pid:number,host:string,session:string) {
  if (!desktopProcess(pid,host,session)) return false;
  const {stdout}=await run("/bin/ps",["-ww","-p",String(pid),"-o","args="],options);
  return matchesSessionArg(stdout,session);
}

// A transcript and a host ID alone are not caller authentication. Require
// the live helper socket to belong to a descendant of the same Desktop CLI.
export async function desktopAncestor(pid:number, host:string, session:string,
    info=processInfo, matches:(pid:number,host:string,session:string)=>boolean|Promise<boolean>=processSession) {
  for(let n=0;n<8;n++) {
    const p=await info(pid);
    if (p.path.startsWith(binary) && p.path.endsWith("/claude.app/Contents/MacOS/claude")) {
      const launcher=await info(p.parent);
      return launcher.path===root+"Helpers/disclaimer" &&
        (await info(launcher.parent)).path===root+"MacOS/Claude" && matches(pid,host,session);
    }
    pid=p.parent;
    if (pid<=1) return false;
  }
  return false;
}

export async function claudePeer(socket:Socket,host:string) {
  const client=socket.remotePort, server=socket.localPort;
  if (process.platform!=="darwin" || !client || !server || socket.remoteAddress!=="127.0.0.1" ||
      socket.localAddress!=="127.0.0.1" || socket.destroyed) return false;
  try {
    const identity=claudeSession(host);
    if (!identity) return false;
    const {stdout}=await run("/usr/sbin/lsof",["-nP","-a","-iTCP:"+client,"-sTCP:ESTABLISHED","-Fpn"],options);
    const pid=clientPid(stdout,client,server);
    return !!pid && await desktopAncestor(pid,host,identity.id) && !socket.destroyed &&
      claudeSession(host)?.id===identity.id;
  } catch {return false;}
}

export async function claudeRefusal(socket:Socket,thread:unknown,check=claudePeer) {
  if (typeof thread==="string" && thread.startsWith("local_") && !await check(socket,thread))
    return {status:403,body:{error:"Claude Desktop caller unavailable or unverified"}};
}
