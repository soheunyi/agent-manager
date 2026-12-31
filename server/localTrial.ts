import { localFileIdentity } from "./localFileIdentity.ts";
import { mergeQueue, needsMain } from "./mergeQueue.ts";
import { agyId } from "./agyIdea.ts";
import { watchMain } from "./mergeApproval.ts";
import { mainBinding } from "./mainBinding.ts";
// The operator must prepare the existing store and registry while stopped.
import { freshCodexQuota, resumeSecondary } from "./codexWorkerAccounts/fresh.ts";
import { claudeHost } from "./claudeIdea.ts";
import { desktopInbox, activeDesktopTurn } from "./desktopTrial.ts";
import { readOwnerTurn, replyToIdeaCommand, withIdeaResultOwner } from "./codexDirect.ts";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Snapshot } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import type { HerdrAgent } from "./herdr.ts";
import type { Registry } from "./registry.ts";
import type { reserveModeAwareService } from "./registryWriter.ts";
import type { WorkerLifecycle } from "./workerLifecycle.ts";
import { localIdeaProfile, primaryIdeaThread } from "./localIdeaProfile.ts";
import { localIdeaService } from "./localIdeaService.ts";
import { localReviewService } from "./localReviewService.ts";
import { mainException } from "./mainExceptions.ts";
import { finishedReview, trialReview } from "./trialReview.ts";
import { assertPrAutomationReady, resolvePrAutomationConfig } from "./prAutomationConfig.ts";
import { isReviewProject, sameProject } from "./reviewProject.ts";

export function desktopCommands(context:()=>ActionContext, connect=withIdeaResultOwner) {
  const inbox=desktopInbox(context);
  return {
    inbox,
    read:(id:string,full:boolean)=>connect(async rpc=>{
      let partial=false;
      const result=await readOwnerTurn(rpc,id,full,thread=>activeDesktopTurn(thread,()=>{partial=true;}));
      if (!partial) return result;
      // Only a concurrent partial append gets one fresh read. The proof
      // still checks the original turn, receipt clock and owner generation.
      await new Promise(resolve=>setTimeout(resolve,30));
      return readOwnerTurn(rpc,id,full,activeDesktopTurn);
    }),
    reply:(intent:import("./ideaCaller.ts").VerifiedIntent,result:object,current:()=>boolean)=>{
      const {op,key}=JSON.parse(intent.raw);
      if(agyId(intent.binding.threadId)||claudeHost(intent.binding.threadId)) return inbox(intent.binding,{op,key,result},current,false,intent.claudeId);
      return connect(rpc=>replyToIdeaCommand(rpc,intent.binding.threadId,intent.turnId,
        {op,key},result,current,()=>inbox(intent.binding,{op,key,result},current,true)));
    },
  };
}

export function trialStore(instance: string) {
  if (!/^[a-f0-9-]{36}$/.test(instance)) throw Error("Invalid trial ID");
  return join(homedir(),".config","agent-manager","writer","local-"+instance+".db");
}

export function trialStoreIdentity(path:string, expected?:unknown) {
  const file = lstatSync(path,{bigint:true});
  if (!file.isFile() || file.nlink !== 1n || file.size < 4096n ||
      file.uid !== BigInt(process.getuid!()) || (file.mode & 0o077n)) throw Error("Invalid local store");
  return localFileIdentity(file, expected);
}

export function trialQuota(phase: "active" | "draining") {
  return phase === "active" && process.env.AM_CODEX_SECOND_WORKERS === "1"
    ? freshCodexQuota() : undefined;
}

export function localTrial(reservation: ReturnType<typeof reserveModeAwareService>,
    registry: Registry, runtime: DispatchRuntime, io: {
      context(): ActionContext;
      live(): Promise<HerdrAgent[]>;
      screen(pane:string): Promise<string>;
      account(agent:string,session:string): "primary" | "second" | null;
      issue(reason:string): void;
    }) {
  const m = reservation.mode;
  if (!m) return;
  if (m.phase === "staged") throw Error("Local trial is not active");
  const base = localIdeaProfile(reservation,registry);
  const ws = m.workstream;
  const streams = [m,...(m.members??[])];
  const db = registry.getDatabase();
  const path = trialStore(m.instance);
  const pin = db.prepare("SELECT store,project FROM local_trial WHERE workstream=? AND instance=? AND generation=?");
  const receipt = pin.get(ws,m.instance,m.generation);
  if (!receipt || receipt.store !== trialStoreIdentity(path, receipt.store) ||
      !sameProject(receipt.project, registry.getWorkstream(ws)?.name)) throw Error("Invalid local trial receipt");
  const prConfig = resolvePrAutomationConfig();
  const reviewProject = isReviewProject(receipt.project);
  if (reviewProject && !prConfig.enabled && prConfig.source !== "config") {
    throw Error(
      `PR automation is not configured for "${String(receipt.project)}". Enable developer PR automation or explicitly disable it first.`,
    );
  }
  const usePr = prConfig.enabled && reviewProject;
  if (usePr) assertPrAutomationReady(prConfig);
  const writer = usePr ? trialReview(m,"verify") : null;
  if (usePr && !writer) throw Error("Missing review binding");
  const enabledLocal = (id:string) => {
    try {
      const current = pin.get(ws,m.instance,m.generation);
      return base.enabledLocal(id) && current?.store === receipt.store &&
        current?.project === receipt.project && sameProject(receipt.project, registry.getWorkstream(ws)?.name) &&
        trialStoreIdentity(path, receipt.store) === receipt.store;
    } catch { return false; }
  };
  const main = (id:string,agent:string,thread:string) => {
    if (!enabledLocal(id) || registry.getWorkstream(id)?.main_agent_id !== agent) return false;
    const row = registry.get(agent);
    return !!row && row.ended_at === null && row.external_id === thread && !row.parent_id &&
      (row.source === "codex-app" ? primaryIdeaThread(thread) : ["claude-app","agy-app"].includes(row.source));
  };
  // One watch per workstream. A second one could restart the time that merge answers in Main rely on.
  const mains = new Map(streams.map(({workstream:id}) => [id,watchMain(db,id,main)]));
  // Before the service starts: its owner lookups stop for good when the stored schema changes after that.
  const binding = writer ? mainBinding(db,ws) : null;
  // The watch keeps a clock time, which can repeat. Count its updates, so that no two bindings of Main are equal.
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS main_changes(workstream TEXT PRIMARY KEY, n INTEGER NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS main_changed AFTER UPDATE ON temp.main_since
    BEGIN UPDATE main_changes SET n=n+1 WHERE workstream=NEW.workstream; END;`);
  for (const {workstream:id} of streams) db.prepare("INSERT OR IGNORE INTO temp.main_changes VALUES(?,1)").run(id);
  const changes = db.prepare("SELECT n FROM temp.main_changes WHERE workstream=?");
  const currentMain = (id:string) => {
    const chat = mains.get(id)?.(); // Read this first. It can record a change itself.
    return chat ? {agent:chat.agent,threadId:chat.threadId,generation:Number(changes.get(id)!.n)} : null;
  };
  let review:ReturnType<typeof localReviewService>|null=null;
  const quota = trialQuota(m.phase);
  const service = localIdeaService({
    ...desktopCommands(io.context),
    ...(writer ? {
      async review(b,job,current) {
        if (!review || b.workstream !== ws) throw Error("No review writer");
        const result=await review.command(b,job,current) as {state:string;opinion?:{verdict:string}};
        if (!current()) throw Error("Owner changed");
        if (needsMain(job.op,result.opinion?.verdict)) {
          const item={kind:job.op==="dispute"?"review-dispute" as const:job.op,pr:job.pr,head:job.head};
          const notice=await mainException(io.context(),{workstream:ws,permits:main},item);
          return {...result,notice:notice.status};
        }
        return result;
      },
      reviewed: finishedReview,
    } : {}),
    main: currentMain,
    ...io,registry,runtime,path,profile:{...base,enabledLocal},workstream:ws,
    members:m.members?.map(v=>v.workstream), phase:m.phase,machine:m.instance,
    quota, resume: quota ? resumeSecondary : undefined,
    alert: async (item,workstream=ws) => {
      const r=await mainException(io.context(),{workstream,permits:main},item);
      if (r.status === "held") io.issue("missing-main");
    },
    observe: row => {
      db.prepare("INSERT OR IGNORE INTO local_observations(instance,channel,id,event,at) VALUES(?,?,?,?,?)")
        .run(m.instance,row.channel,row.id,JSON.stringify(row),Date.now());
    },
  });
  review = writer && localReviewService(writer,{...io,runtime,service,main});
  const merge=writer && mergeQueue(writer,{
    current:()=>service.admit(ws) && isReviewProject(io.context().registry.getWorkstream(ws)?.name),
    lookup:idea=>service.owners.byIdea(idea),inbox:desktopInbox(io.context),issue:io.issue,
    main:()=>{
      const chat=mains.get(ws)!();
      return chat && {...chat,binding:binding!()};
    },
    ask:async (asked,pr,nonce,text)=>{
      const permits=(id:string,agent:string,thread:string)=>main(id,agent,thread) && binding!()===asked;
      return (await mainException(io.context(),{workstream:ws,permits},{kind:"merge-approval",pr,nonce,text})).status==="recorded";
    },
  });
  const next = new Map<string,number>();
  async function reconcile(reason:"poll"|"worker") {
    if (!next.has(ws) || !review || !service.admit()) return;
    try {
      const inventory=await review.runtime.reconcile(reason);
      void merge?.(inventory);
    }
    catch { io.issue("review-reconciliation"); }
  }
  return {
    ws, service,
    poll(s:Snapshot,lifecycle:WorkerLifecycle,now:number) {
      if (!["herdr","registry"].every(source=>s.health.some(h=>h.source===source && h.ok))) return;
      for (const {workstream:id} of streams) {
        try {
          if (!enabledLocal(id) || !s.workstreams?.some(w=>w.id===id)) continue;
          if (!next.has(id)) {
            service.recover(s,lifecycle,id);
            next.set(id,0);
          } else {
            service.syncLinks(id);
          }
          if (now >= next.get(id)!) {
            next.set(id,now+60_000);
            service.pump(id);
            if (id===ws) void reconcile("poll");
          }
        } catch { io.issue("trial-poll"); }
      }
    },
    async publish(name:string,label?:string|null) {
      if (!review || !isReviewProject(name)) return false;
      if (label?.startsWith("review-pr-")) await reconcile("worker");
      return true;
    },
  };
}
