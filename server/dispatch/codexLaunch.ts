import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { HerdrAgent, HerdrProcessInfo } from "../herdr.ts";
import type { AgentView } from "../../shared/types.ts";
import { verifiedHerdrCodexSession } from "../codexThreads.ts";
import type { WorkerLaunch } from "../codexWorkerAccounts/fresh.ts";

// Only a server-prepared local resume qualifies. Some Codex builds do not
// run SessionStart until after the first prompt. Keep the two sources distinct.
const pins = new Map<string,{name:string; id:string; home:string; pid?:number; until:number}>();
export function trackCodexLaunch(pane:string,name:string,launch:WorkerLaunch) {
  pins.set(pane,{name,id:launch.session,home:launch.home,until:Date.now()+60000});
}

async function ownsRollout(pid:number,home:string,id:string) {
  const root=join(realpathSync(home),"sessions")+sep;
  const {stdout}=await promisify(execFile)("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-Fn"],{timeout:1500});
  const paths=new Set(stdout.split("\n").filter(line=>line.startsWith("n") && line.includes("/sessions/") && line.endsWith(".jsonl")));
  const file=Array.from(paths)[0]?.slice(1);
  return paths.size===1 && !!file && file.startsWith(root) && file.endsWith("-"+id+".jsonl") && realpathSync(file)===file;
}

export async function withCodexLaunch(row:HerdrAgent, inspect:()=>Promise<HerdrProcessInfo|null>, owns=ownsRollout) {
  const pane=row.pane_id, pin=pins.get(pane);
  if (!pin) return row;
  if (row.agent_session?.value || row.agent!=="codex" || row.name!==pin.name || (!pin.pid && Date.now()>=pin.until)) {
    pins.delete(pane);
    return row;
  }
  try {
    const info=await inspect();
    const procs=info?.foreground_processes?.filter(p=>p.name==="codex");
    const proc=procs?.[0];
    if (info?.pane_id!==pane || procs?.length!==1 || !proc || proc.argv?.[1]!=="resume" ||
        proc.argv[2]!==pin.id || !Number.isSafeInteger(proc.pid) || proc.pid<=0) return row;
    // Renew only against the same process and open account file on long turns.
    if (!pin.pid || Date.now()+15000>=pin.until) {
      if ((pin.pid && pin.pid!==proc.pid) || !await owns(proc.pid,pin.home,pin.id)) return row;
      pin.until=Date.now()+60000;
    }
    if (pins.get(pane)!==pin || (pin.pid && pin.pid!==proc.pid)) return row;
    pin.pid=proc.pid;
    return {...row,agent_session:{value:pin.id,source:"local:codex-launch",agent:"codex",kind:"id"}};
  } catch { return row; }
}

export function localCodexSession(a:AgentView) {
  const h=a.herdr;
  const pin=h && pins.get(h.paneId);
  return h?.agentSessionSource==="local:codex-launch" && pin?.pid &&
    h.agentSession===pin.id && h.name===pin.name && Date.now()<pin.until ? pin.id : verifiedHerdrCodexSession(a);
}
