// Stopped-profile operator only. No environment toggle and no remote action.
// Reconcile under the profile reservation before each transition.
import { claudeSession } from "./claudeIdea.ts";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { changeLocalMode, type ModeTarget, type LocalMode } from "./registryWriter.ts";
import { trialStore, trialStoreIdentity } from "./localTrial.ts";
import { trialBackup } from "./trialBackup.ts";
import { trialReview } from "./trialReview.ts";
import { ExecutionStore } from "./executionStore.ts";
import { initializeMainExceptions } from "./mainExceptions.ts";
import { initializeMapReceipts } from "./ideaMapRequests.ts";
import { initializeDecisions } from "./workerDecisions.ts";
import { ideaOwners, initializeIdeaPins, pinIdeaOwner, type IdeaOwner } from "./ideaOwnership.ts";
import { primaryIdeaThread } from "./localIdeaProfile.ts";
import { PR_REVIEW_WORKSTREAM } from "./health.ts";

type Mode = Readonly<LocalMode>;
type Reconcile = (mode: Mode, operation: "stage" | "activate" | "drain" | "rollback") => boolean;

function requireState(ok:unknown): asserts ok {
  if (!ok) throw Error("Incomplete local trial reconciliation");
}

function withRegistry<T>(mode: Mode, fn:(db:DatabaseSync, project:string)=>T) {
  const file = join(homedir(),".config","agent-manager","registry.db");
  const stat = lstatSync(file,{bigint:true});
  requireState(stat.isFile() && stat.nlink===1n && stat.dev+":"+stat.ino===mode.registry);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL");
    const row = db.prepare("SELECT name FROM workstreams WHERE id=? AND coordinator_id=?")
      .get(mode.workstream,mode.coordinator);
    requireState(row && typeof row.name === "string" && row.name);
    return fn(db,row.name);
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

function requireSettled(m:Mode) {
  const store = new ExecutionStore(trialStore(m.instance));
  try {
    const metrics = store.localDeliveryMetrics(m.workstream);
    requireState(!store.openAttempts(m.workstream).length && !metrics.pending && !metrics.claimed && !metrics.unknown);
  } finally { store.close(); }
}

export function trialOperator(reconciled:Reconcile) {
  return {
    stage(target:ModeTarget, expectedEpoch:number, confirmedExitAt?:number) {
      return changeLocalMode({op:"stage",target,expectedEpoch,confirmedExitAt},reconciled)!;
    },
    activate(expected:Mode, owners:readonly IdeaOwner[], confirmedExitAt?:number) {
      return changeLocalMode({op:"activate",expected,confirmedExitAt},mode=>{
        requireState(owners.length && reconciled(mode,"activate")===true);
        return withRegistry(mode,(db,project)=>{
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
              receipt.project===project && receipt.store===trialStoreIdentity(file));
            requireSettled(mode);
          }
          const policy = { instance:mode.instance,enabledLocal:(ws:string)=>ws===mode.workstream,primary:primaryIdeaThread,claude:(id:string)=>!!claudeSession(id) };
          const lookup = ideaOwners(db,policy);
          const seen = new Set<string>();
          for (const o of owners) {
            requireState(o.workstream===mode.workstream && !seen.has(o.idea));
            seen.add(o.idea);
            if (!lookup.byThread(o.threadId)) pinIdeaOwner(db,policy,o);
            const current = lookup.byThread(o.threadId);
            requireState(current && current.agent===o.agent && current.idea===o.idea);
          }
          requireState(db.prepare("SELECT COUNT(*) AS n FROM idea_owner_pins WHERE workstream=?")
            .get(mode.workstream)?.n===seen.size);
          if (project===PR_REVIEW_WORKSTREAM) trialReview(mode,"activate");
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
            receipt.generation===mode.generation && receipt.store===trialStoreIdentity(trialStore(mode.instance)));
          if (project===PR_REVIEW_WORKSTREAM) trialReview(mode,"drain");
          const store=new ExecutionStore(trialStore(mode.instance));
          try { return !store.openAttempts(mode.workstream).some(a=>a.state==="queued"); }
          finally { store.close(); }
        });
      })!;
    },
    rollback(expected:Mode) {
      return changeLocalMode({op:"rollback",expected},mode=>{
        requireState(reconciled(mode,"rollback")===true);
        return withRegistry(mode,(db,project)=>{
          trialBackup(mode,project,"rollback");
          const receipt=installed(db,"local_trial") && db.prepare("SELECT * FROM local_trial WHERE instance=?")
            .get(mode.instance);
          if (receipt) {
            requireState(receipt.workstream===mode.workstream && receipt.instance===mode.instance && receipt.generation===mode.generation &&
              receipt.project===project && receipt.store===trialStoreIdentity(trialStore(mode.instance)));
            requireSettled(mode);
          } else requireState(mode.phase==="staged");
          if (project===PR_REVIEW_WORKSTREAM) trialReview(mode,"rollback");
          if (receipt) {
            db.exec("BEGIN IMMEDIATE");
            try {
              db.prepare("DELETE FROM idea_owner_pins WHERE instance=? AND workstream=?").run(mode.instance,mode.workstream);
              db.exec("COMMIT");
            } finally { if (db.isTransaction) db.exec("ROLLBACK"); }
          }
          return true;
        });
      });
    },
  };
}
