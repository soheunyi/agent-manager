// Called only while the operator owns the stopped profile. Capture committed
// SQLite pages, including WAL content. Never copy files over a live profile.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LocalMode } from "./registryWriter.ts";
import { trialStore } from "./localTrial.ts";
import { prAutomationConfigPath, resolvePrAutomationConfig } from "./prAutomationConfig.ts";
import { isReviewProject } from "./reviewProject.ts";

function durable(path:string, digest=false) {
  const fd=openSync(path,"r");
  try {
    fsyncSync(fd);
    if (!digest) return;
    const hash=createHash("sha256");
    const block=Buffer.alloc(65536);
    let n;
    while ((n=readSync(fd,block))>0) hash.update(block.subarray(0,n));
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

function capture(source:string, dest:string) {
  const st=lstatSync(source);
  if (!st.isFile() || st.nlink!==1 || st.uid!==process.getuid?.() || !st.size)
    throw Error("Unverified trial backup source");
  const db=new DatabaseSync(source,{readOnly:true});
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    db.prepare("VACUUM INTO ?").run(dest);
  } finally { db.close(); }
  const image=new DatabaseSync(dest);
  try {
    image.exec("PRAGMA trusted_schema=OFF");
    if (image.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode!=="delete" ||
        image.prepare("PRAGMA quick_check").get()?.quick_check!=="ok") throw Error("Invalid backup");
  } finally { image.close(); }
  return durable(dest,true);
}

export function trialBackup(m:Readonly<LocalMode>, project:string, operation:"activate"|"rollback"|"retire"|"volume") {
  const root=join(homedir(),".config","agent-manager");
  const parent=join(root,"writer","backups");
  if (!lstatSync(parent,{throwIfNoEntry:false})) mkdirSync(parent,{mode:0o700});
  const st=lstatSync(parent);
  if (!st.isDirectory() || st.uid!==process.getuid?.() || st.mode & 0o077) throw Error("Unsafe backup path");
  const dir=mkdtempSync(join(parent,m.instance+"-"+operation+"-"));
  const sources=[join(root,"registry.db"),join(root,"writer","authority.db")];
  const reviews=join(root,"reviews","pr-review.db");
  // Before enrollment the ledger is optional and shared across workstreams.
  // For an active review writer a missing ledger still blocks migration.
  if ((operation==="retire" || operation==="rollback") && m.phase==="staged") {
    if (lstatSync(reviews,{throwIfNoEntry:false})) sources.push(reviews);
  } else if (isReviewProject(project)) {
    const prConfig = resolvePrAutomationConfig();
    if (prConfig.enabled || prConfig.source !== "config") sources.push(reviews);
  }
  const store=trialStore(m.instance);
  if (lstatSync(store,{throwIfNoEntry:false})) sources.push(store);
  const files=sources.map(path=>{
    const name=path.slice(path.lastIndexOf("/")+1);
    return {name,sha256:capture(path,join(dir,name))};
  });
  const prConfigFile = prAutomationConfigPath();
  const prConfigStat = lstatSync(prConfigFile, { throwIfNoEntry: false });
  if (prConfigStat) {
    if (!prConfigStat.isFile() || prConfigStat.nlink !== 1 || prConfigStat.uid !== process.getuid?.() || (prConfigStat.mode & 0o077) !== 0) {
      throw Error("Unverified PR automation config backup source");
    }
    const dest = join(dir, "pr-automation.json");
    copyFileSync(prConfigFile, dest);
    chmodSync(dest, 0o600);
    files.push({ name: "pr-automation.json", sha256: durable(dest, true)! });
  }
  const manifest=join(dir,"manifest.json");
  writeFileSync(manifest,JSON.stringify({instance:m.instance,workstream:m.workstream,generation:m.generation,
    operation,files}),{flag:"wx",mode:0o600});
  durable(manifest);
  durable(dir);
  durable(parent);
  return dir;
}
