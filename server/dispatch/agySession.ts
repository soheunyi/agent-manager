import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { HerdrAgent, HerdrProcessInfo } from "../herdr.ts";

// The interactive CLI does not expose a session ID before its first turn.
// ACP creates an empty native conversation without sending a brief or granting tools.
export function prepareAgySession(cwd: string, run = spawn) {
  return session(cwd,run);
}

async function session(cwd: string, run: typeof spawn, load?: {id:string; update:ReturnType<typeof nativeAgyReport>["update"]}): Promise<string> {
  if (!isAbsolute(cwd)) throw Error("Missing Antigravity project");
  const child = run("agy", ["acp"], { cwd, stdio: ["pipe","pipe","ignore"] });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const send = (id: number, method: string, params: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc:"2.0", id, method, params }) + "\n");
  child.on("error", () => lines.close());
  child.stdin.on("error", () => lines.close());
  try {
    send(1,"initialize",{protocolVersion:1, clientCapabilities:{}});
    let initialized = false;
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.id === undefined) {
        if (load && msg.method==="session/update" && msg.params?.sessionId===load.id) load.update(msg.params.update);
        continue;
      }
      if (msg.jsonrpc !== "2.0" || msg.method || !msg.result || msg.error) break;
      if (!initialized && msg.id === 1 && msg.result.protocolVersion === 1) {
        initialized = true;
        if (load) send(2,"session/load",{cwd,mcpServers:[],sessionId:load.id});
        else send(2,"session/new",{cwd,mcpServers:[]});
      } else if (initialized && msg.id === 2) {
        // ACP load can acknowledge with {}. Replay events are already
        // filtered by the requested session. Reject conflicting IDs.
        if (typeof msg.result!=="object" || Array.isArray(msg.result)) break;
        if (load && !("sessionId" in msg.result)) return load.id;
        const id = msg.result.sessionId;
        if (typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return id;
        break;
      } else break;
    }
    throw Error("No verified Antigravity conversation");
  } finally {
    lines.close();
    child.stdin.end();
    await closed;
    clearTimeout(timer);
  }
}

// Herdr reports the native ID after the first turn. Until then, only the
// server's fresh ACP launch may use the CLI process and its open database.
const pending = new Map<string,{name:string; id:string; until:number; pid?:number}>();
export function trackAgyLaunch(pane:string,name:string,id:string) {
  pending.set(pane,{name,id,until:Date.now()+60_000});
}

async function openConversation(pid:number,id:string) {
  const file=join(homedir(),".gemini","antigravity-cli","conversations",id+".db");
  const {stdout}=await promisify(execFile)("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-Fn",file],{timeout:1500});
  return stdout.split("\n").includes("n"+file);
}

export async function withAgyLaunch(row:HerdrAgent, inspect:()=>Promise<HerdrProcessInfo|null>, opened=openConversation) {
  const pane=row.pane_id;
  const pin=pending.get(pane);
  if (!pin) return row;
  if (row.agent_session?.value || row.agent!=="agy" || row.name!==pin.name ||
      (!pin.pid && Date.now()>=pin.until)) {
    pending.delete(pane);
    return row;
  }
  try {
    const info=await inspect();
    const procs=info?.foreground_processes?.filter(p=>p.name==="antigravity");
    const proc=procs?.[0];
    if (info?.pane_id!==pane || procs?.length!==1 || !proc || proc.argv?.[1]!=="--conversation" ||
        proc.argv[2]!==pin.id || !Number.isSafeInteger(proc.pid) || proc.pid<=0) return row;
    if (!pin.pid || Date.now()+15000>=pin.until) {
      if ((pin.pid && pin.pid!==proc.pid) || !await opened(proc.pid,pin.id)) return row;
      pin.until=Date.now()+60000;
    }
    if (pending.get(pane)!==pin || Date.now()>=pin.until || (pin.pid && pin.pid!==proc.pid)) return row;
    pin.pid=proc.pid;
    // The registry still rejects inconsistent workspace or activity evidence.
    // A prepared CLI process alone must never override that rejection.
    return {...row,agent_session:{value:pin.id,source:"local:agy-launch"}};
  } catch { return row; }
}

// Narrow panes wrap the result ID and may omit the token separator. Read
// only the final assistant response to this attempt, never thoughts or tools.
export function nativeAgyReport(attempt: string) {
  const marker="First line AM-RESULT "+attempt+" followed by";
  let suffix="", matched=false, inPrompt=false;
  let answer:string|null="";
  return {
    update(event:{sessionUpdate:string;content?:{type:string;text?:string}}) {
      const kind=event.sessionUpdate;
      const chunk=event.content?.type==="text" && typeof event.content.text==="string" ? event.content.text : "";
      if (kind==="user_message_chunk") {
        if (!inPrompt) { matched=false; suffix=""; }
        inPrompt=true;
        answer="";
        const text=suffix+chunk;
        matched ||= text.includes(marker);
        suffix=text.slice(1-marker.length);
      } else if (kind==="tool_call" || kind==="agent_thought_chunk") {
        inPrompt=false;
        answer="";
      } else if (kind==="agent_message_chunk") {
        inPrompt=false;
        if (answer!==null) answer=answer.length+chunk.length>32000 ? null : answer+chunk;
      }
    },
    result() {
      if (!/^att_[0-9a-f]{32}$/.test(attempt) || !matched || answer===null) return null;
      const lines=answer.trim().split(/\r?\n/);
      const first=lines.shift();
      if (lines.pop()!=="AM-END" || lines.some(line=>/AM-RESULT|AM-END/.test(line))) return null;
      const result=lines.join("\n").trim();
      if (!result || Buffer.byteLength(result)>32000) return null;
      if (first==="AM-RESULT "+attempt+" OK") return {status:"succeeded",result} as const;
      if (first==="AM-RESULT "+attempt+" FAILED") return {status:"failed",result} as const;
      return null;
    },
  };
}

export async function loadAgyReport(cwd:string,id:string,attempt:string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
  const reader=nativeAgyReport(attempt);
  const loaded=await session(cwd,spawn,{id,update:reader.update});
  return loaded===id ? reader.result() : null;
}
