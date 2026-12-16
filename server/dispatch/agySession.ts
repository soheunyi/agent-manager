import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { HerdrAgent, HerdrProcessInfo } from "../herdr.ts";

// The interactive CLI does not expose a session ID before its first turn.
// ACP creates an empty native conversation without sending a brief or granting tools.
export async function prepareAgySession(cwd: string, run = spawn): Promise<string> {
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
      if (msg.id === undefined) continue;
      if (msg.jsonrpc !== "2.0" || msg.method || !msg.result || msg.error) break;
      if (!initialized && msg.id === 1 && msg.result.protocolVersion === 1) {
        initialized = true;
        send(2,"session/new",{cwd,mcpServers:[]});
      } else if (initialized && msg.id === 2) {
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
      row.completion_seq || Date.now()>=pin.until) {
    pending.delete(pane);
    return row;
  }
  try {
    const info=await inspect();
    const procs=info?.foreground_processes?.filter(p=>p.name==="antigravity");
    const proc=procs?.[0];
    if (info?.pane_id!==pane || procs?.length!==1 || !proc || proc.argv?.[1]!=="--conversation" ||
        proc.argv[2]!==pin.id || !Number.isSafeInteger(proc.pid) || proc.pid<=0) return row;
    if (!pin.pid && !await opened(proc.pid,pin.id)) return row;
    if (pending.get(pane)!==pin || Date.now()>=pin.until || (pin.pid && pin.pid!==proc.pid)) return row;
    pin.pid=proc.pid;
    return {...row,agent_session:{value:pin.id,source:"local:agy-launch"}};
  } catch { return row; }
}
