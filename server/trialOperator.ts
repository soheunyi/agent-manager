import { localFileIdentity } from "./localFileIdentity.ts";
import { agySession } from "./agyIdea.ts";
// Stopped-profile operator only. No environment toggle and no remote action.
// Reconcile under the profile reservation before each transition.
import { claudeSession } from "./claudeIdea.ts";
import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { matchesMember, type LocalMember, changeLocalMode, inspectStoppedMode, type ModeTarget, type LocalMode } from "./registryWriter.ts";
import { trialStore, trialStoreIdentity } from "./localTrialCore.ts";
import { trialBackup } from "./trialBackup.ts";
import { ExecutionStore } from "./executionStore.ts";
import { initializeMainExceptions } from "./mainExceptions.ts";
import { initializeMapReceipts } from "./ideaMapRequests.ts";
import { initializeDecisions } from "./workerDecisions.ts";
import { enrollWorkstream, initializeIdeaPins, type IdeaOwner } from "./ideaOwnership.ts";
import { primaryIdeaThread } from "./localIdeaProfile.ts";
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

export type LegacyReturnCheck =
  | { status: "direct-return"; instance: string; epoch: number; workstream: string }
  | { status: "rollback-and-reactivate"; reason: "no-ledger" | "coordinator-mode" | "no-active-mode"; hasActiveMode: boolean }
  | {
      status: "blocked-stale-review-writer";
      reason: "instance-epoch-mismatch" | "missing-review-trial" | "workstream-mismatch" | "server-writer-without-active-mode" | "invalid-ledger";
      stored: { mode: string; instance: string | null; epoch: number | null; workstream: string | null } | null;
      current: { instance: string; epoch: number; workstream: string } | null;
    };

/**
 * Read-only pre-flight check before returning to the pre-transition release (11515d86).
 * Never creates, modifies or overwrites authority.db, registry.db or pr-review.db.
 */
export function inspectLegacyReturn(): LegacyReturnCheck {
  const { mode, epoch } = inspectStoppedMode();
  const activeReview = mode && (mode.phase === "active" || mode.phase === "draining") && isReviewProject(mode.project)
    ? { instance: mode.instance, epoch: mode.generation, workstream: mode.workstream }
    : null;
  const ledger = join(homedir(), ".config", "agent-manager", "reviews", "pr-review.db");
  const stat = lstatSync(ledger, { throwIfNoEntry: false });
  if (!stat) {
    return { status: "rollback-and-reactivate", reason: "no-ledger", hasActiveMode: mode !== null };
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size === 0) {
    return { status: "blocked-stale-review-writer", reason: "invalid-ledger", stored: null, current: activeReview };
  }
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const hasTable = (name: string) =>
      !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    if (!["heads", "reviews", "deliveries", "round_holds"].every(hasTable)) {
      return { status: "blocked-stale-review-writer", reason: "invalid-ledger", stored: null, current: activeReview };
    }
    const writer = hasTable("review_writer")
      ? (db.prepare("SELECT mode, instance, workstream, generation FROM review_writer LIMIT 2").all() as Array<{
          mode: string; instance: string; workstream: string; generation: number;
        }>)
      : [];
    const trial = hasTable("review_trial")
      ? (db.prepare("SELECT instance, epoch, mode, generation FROM review_trial LIMIT 2").all() as Array<{
          instance: string; epoch: number; mode: string; generation: number;
        }>)
      : [];
    if (writer.length > 1 || trial.length > 1) {
      return { status: "blocked-stale-review-writer", reason: "invalid-ledger", stored: null, current: activeReview };
    }
    const w = writer[0];
    const t = trial[0];
    if (!w) {
      return {
        status: "rollback-and-reactivate",
        reason: activeReview ? "coordinator-mode" : "no-active-mode",
        hasActiveMode: mode !== null,
      };
    }
    const stored = {
      mode: w.mode,
      instance: t?.instance ?? null,
      epoch: t?.epoch ?? null,
      workstream: w.workstream ?? null,
    };
    if (t && (t.mode !== w.mode || t.generation !== w.generation)) {
      return { status: "blocked-stale-review-writer", reason: "invalid-ledger", stored, current: activeReview };
    }
    if (w.mode === "coordinator") {
      if (w.generation > 0 && activeReview && w.workstream !== activeReview.workstream) {
        return { status: "blocked-stale-review-writer", reason: "workstream-mismatch", stored, current: activeReview };
      }
      if (t && t.epoch >= epoch) {
        return { status: "blocked-stale-review-writer", reason: "instance-epoch-mismatch", stored, current: activeReview };
      }
      return {
        status: "rollback-and-reactivate",
        reason: activeReview ? "coordinator-mode" : "no-active-mode",
        hasActiveMode: mode !== null,
      };
    }
    if (!activeReview) {
      return { status: "blocked-stale-review-writer", reason: "server-writer-without-active-mode", stored, current: null };
    }
    if (!t) {
      return { status: "blocked-stale-review-writer", reason: "missing-review-trial", stored, current: activeReview };
    }
    if (w.workstream !== activeReview.workstream) {
      return { status: "blocked-stale-review-writer", reason: "workstream-mismatch", stored, current: activeReview };
    }
    if (t.instance !== activeReview.instance || t.epoch !== activeReview.epoch || epoch !== activeReview.epoch) {
      return { status: "blocked-stale-review-writer", reason: "instance-epoch-mismatch", stored, current: activeReview };
    }
    return { status: "direct-return", ...activeReview };
  } finally {
    db.close();
  }
}

function requireSettled(m:Mode) {
  const store = new ExecutionStore(trialStore(m.instance));
  try {
    for (const {workstream} of [m,...(m.members??[])]) {
      const metrics = store.localDeliveryMetrics(workstream);
      if (store.openAttempts(workstream).length || metrics.pending || metrics.claimed || metrics.unknown) throw Error(UNSETTLED);
    }
  } finally { store.close(); }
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
        requireState(reconciled(mode,"extend")===true);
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
          return true;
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
              receipt.project===project && receipt.store===trialStoreIdentity(trialStore(mode.instance),receipt.store));
            requireSettled(mode);
          } else requireState(mode.phase==="staged");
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
