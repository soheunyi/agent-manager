import { localFileIdentity } from "./localFileIdentity.ts";
import { agySession } from "./agyIdea.ts";
// Stopped-profile operator only. No environment toggle and no remote action.
// Reconcile under the profile reservation before each transition.
import { claudeSession } from "./claudeIdea.ts";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { matchesMember, type LocalMember, changeLocalMode, type ModeTarget, type LocalMode } from "./registryWriter.ts";
import { trialStore, trialStoreIdentity } from "./localTrial.ts";
import { trialBackup } from "./trialBackup.ts";
import { trialReview } from "./trialReview.ts";
import { ExecutionStore } from "./executionStore.ts";
import { initializeMainExceptions } from "./mainExceptions.ts";
import { initializeMapReceipts } from "./ideaMapRequests.ts";
import { initializeDecisions } from "./workerDecisions.ts";
import { enrollWorkstream, initializeIdeaPins, type IdeaOwner } from "./ideaOwnership.ts";
import { primaryIdeaThread } from "./localIdeaProfile.ts";
import { resolvePrAutomationConfig } from "./prAutomationConfig.ts";
import { isReviewProject, sameProject } from "./reviewProject.ts";

type Mode = Readonly<LocalMode>;
type Reconcile = (mode: Mode, operation: "stage" | "activate" | "enroll" | "extend" | "drain" | "rollback") => boolean;

function requireState(ok:unknown): asserts ok {
  if (!ok) throw Error("Incomplete local trial reconciliation");
}

function withRegistry<T>(mode: Mode, fn:(db:DatabaseSync, project:string)=>T) {
  const file = join(homedir(),".config","agent-manager","registry.db");
  const stat = lstatSync(file,{bigint:true});
  requireState(stat.isFile() && stat.nlink===1n && localFileIdentity(stat,mode.registry)===mode.registry);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
    const row = db.prepare("SELECT name FROM workstreams WHERE id=?").get(mode.workstream);
    requireState(row && mode.project && sameProject(mode.project,row.name));
    // The stored name, because the receipts of this profile hold it too.
    return fn(db,mode.project);
  } finally { db.close(); }
}

function installed(db:DatabaseSync, table:string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function tables(db:DatabaseSync) {
  if (!installed(db,"idea_owner_pins")) initializeIdeaPins(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!installed(db,"local_map_receipts")) initializeMapReceipts(db);
    if (!installed(db,"main_exceptions")) initializeMainExceptions(db);
    if (!installed(db,"worker_decisions")) initializeDecisions(db);
    db.exec('CREATE TABLE IF NOT EXISTS local_trial(workstream TEXT,instance TEXT PRIMARY KEY,generation INTEGER,project TEXT,store TEXT) STRICT');
    db.exec('CREATE TABLE IF NOT EXISTS local_observations(instance TEXT,channel TEXT,id TEXT,event TEXT,at INTEGER,PRIMARY KEY(instance,channel,id)) STRICT');
    db.exec("COMMIT");
  } finally { if (db.isTransaction) db.exec("ROLLBACK"); }
}

// Separate wording, so a caller can tell unfinished work from a damaged or changed profile.
export const UNSETTLED = "Incomplete local trial reconciliation: unfinished work or undelivered results";

function requireSettled(m:Mode) {
  const store = new ExecutionStore(trialStore(m.instance));
  try {
    for (const {workstream} of [m,...(m.members??[])]) {
      const metrics = store.localDeliveryMetrics(workstream);
      if (store.openAttempts(workstream).length || metrics.pending || metrics.claimed || metrics.unknown) throw Error(UNSETTLED);
    }
  } finally { store.close(); }
}

function requireReviewHandover(project: string): boolean {
  if (!isReviewProject(project)) return false;
  const prConfig = resolvePrAutomationConfig();
  if (prConfig.enabled) return true;
  if (prConfig.source === "config") return false;
  throw Error(`PR automation is not configured for "${project}". Enable developer PR automation or explicitly disable it first.`);
}

export function trialOperator(reconciled:Reconcile) {
  return {
    stage(target:ModeTarget, expectedEpoch:number) {
      return changeLocalMode({op:"stage",target,expectedEpoch},reconciled)!;
    },
    activate(expected:Mode, owners:readonly IdeaOwner[]) {
      return changeLocalMode({op:"activate",expected},mode=>{
        requireState(reconciled(mode,"activate")===true);
        return withRegistry(mode,(db,project)=>{
          const reviewHandover = requireReviewHandover(project);
          trialBackup(mode,project,"activate");
          tables(db);
          const file = trialStore(mode.instance);
          const receipt = db.prepare("SELECT * FROM local_trial WHERE instance=?").get(mode.instance);
          if (!receipt) {
            // Staging never admits work. An empty file left by a crash can
            // be reused only after the execution store validates its schema.
            if (!lstatSync(file,{throwIfNoEntry:false})) new ExecutionStore(file).close();
            requireSettled(mode);
            db.prepare("INSERT INTO local_trial VALUES(?,?,?,?,?)").run(
              mode.workstream,mode.instance,mode.generation,project,trialStoreIdentity(file));
          } else {
            requireState(receipt.workstream===mode.workstream && receipt.instance===mode.instance && receipt.generation===mode.generation &&
              receipt.project===project && receipt.store===trialStoreIdentity(file,receipt.store));
            requireSettled(mode);
          }
          const policy = { instance:mode.instance,enabledLocal:(ws:string)=>ws===mode.workstream,primary:primaryIdeaThread,agy:agySession,claude:(id:string)=>!!claudeSession(id) };
          enrollWorkstream(db,policy,mode.workstream,owners);
          if (reviewHandover) trialReview(mode,"activate");
          return true;
        });
      })!;
    },
    // Add to a current roster without replacing a pin or changing the writer.
    enroll(expected:Mode, workstream:string, owners:readonly IdeaOwner[]) {
      return changeLocalMode({op:"enroll",expected},mode=>{
        requireState([mode,...(mode.members??[])].some(m=>m.workstream===workstream) &&
          owners.length && reconciled(mode,"enroll")===true);
        return withRegistry(mode,(db,project)=>{
          const receipt=db.prepare("SELECT * FROM local_trial WHERE instance=?").get(mode.instance);
          requireState(receipt && receipt.workstream===mode.workstream && receipt.generation===mode.generation &&
            receipt.project===project && receipt.store===trialStoreIdentity(trialStore(mode.instance),receipt.store));
          const target=mode.members?.find(member=>member.workstream===workstream);
          requireState(!target || matchesMember(db,target));
          trialBackup(mode,project,"activate");
          const policy={instance:mode.instance,enabledLocal:(ws:string)=>ws===workstream,
            primary:primaryIdeaThread,agy:agySession,claude:(id:string)=>!!claudeSession(id)};
          enrollWorkstream(db,policy,workstream,owners);
          return true;
        });
      })!;
    },
    // The stopped operator supplies exact links after checking the legacy
    // queue, live inventory and drafts. A failed authority commit leaves
    // inert pins. A retry must account for every one before admission.
    extend(expected:Mode, member:LocalMember, owners:readonly IdeaOwner[]) {
      return changeLocalMode({op:"extend",expected,member},mode=>{
        const target=mode.members!.at(-1)!;
        const prConfig = resolvePrAutomationConfig();
        const allowReviewName = prConfig.source === "config" && !prConfig.enabled;
        requireState((allowReviewName || !isReviewProject(target.project)) && reconciled(mode,"extend")===true);
        return withRegistry(mode,(db,project)=>{
          const receipt=db.prepare("SELECT * FROM local_trial WHERE instance=?").get(mode.instance);
          requireState(receipt && receipt.workstream===mode.workstream && receipt.generation===mode.generation &&
            receipt.project===project && receipt.store===trialStoreIdentity(trialStore(mode.instance),receipt.store));
          requireState(matchesMember(db,target));
          trialBackup(mode,project,"activate");
          // Opening the store can record crash recovery, so check only after the backup.
          requireSettled(mode);
          const policy={instance:mode.instance,enabledLocal:(ws:string)=>ws===target.workstream,primary:primaryIdeaThread,agy:agySession,claude:(id:string)=>!!claudeSession(id)};
          enrollWorkstream(db,policy,target.workstream,owners);
          return true;
        });
      })!;
    },
    drain(expected:Mode) {
      return changeLocalMode({op:"drain",expected},mode=>{
        requireState(reconciled(mode,"drain")===true);
        return withRegistry(mode,(db,project)=>{
          const receipt=db.prepare("SELECT * FROM local_trial WHERE instance=?").get(mode.instance);
          requireState(receipt && receipt.project===project && receipt.workstream===mode.workstream &&
            receipt.generation===mode.generation && receipt.store===trialStoreIdentity(trialStore(mode.instance),receipt.store));
          const store=new ExecutionStore(trialStore(mode.instance));
          try {
            if ([mode,...(mode.members??[])].some(m=>store.openAttempts(m.workstream).some(a=>a.state==="queued"))) return false;
          } finally { store.close(); }
          if (requireReviewHandover(project)) trialReview(mode,"drain");
          return true;
        });
      })!;
    },
    rollback(expected:Mode) {
      return changeLocalMode({op:"rollback",expected},mode=>{
        requireState(reconciled(mode,"rollback")===true);
        return withRegistry(mode,(db,project)=>{
          const reviewHandover = mode.phase === "staged" && !resolvePrAutomationConfig().enabled
            ? false
            : requireReviewHandover(project);
          trialBackup(mode,project,"rollback");
          const receipt=installed(db,"local_trial") && db.prepare("SELECT * FROM local_trial WHERE instance=?")
            .get(mode.instance);
          if (receipt) {
            requireState(receipt.workstream===mode.workstream && receipt.instance===mode.instance && receipt.generation===mode.generation &&
              receipt.project===project && receipt.store===trialStoreIdentity(trialStore(mode.instance),receipt.store));
            requireSettled(mode);
          } else requireState(mode.phase==="staged");
          if (reviewHandover) trialReview(mode,"rollback");
          if (receipt) {
            db.exec("BEGIN IMMEDIATE");
            try {
              db.prepare("DELETE FROM idea_owner_pins WHERE instance=?").run(mode.instance);
              db.exec("COMMIT");
            } finally { if (db.isTransaction) db.exec("ROLLBACK"); }
          }
          return true;
        });
      });
    },
  };
}
