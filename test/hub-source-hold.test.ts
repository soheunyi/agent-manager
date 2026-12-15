import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { backupRegistry, logicalStateDigest, type BackupReceipt } from "../server/registryBackup.ts";
import { lockProfile, reserveServiceProfile } from "../server/registryWriter.ts";
import { sourceHold } from "../server/registryCutover.ts";

let home: string, dir: string, file: string;
const path = (name: string) => join(home,name);
const env = () => ({ HOME: home, PATH: home, AM_PORT: "0", AM_HERDR_SOCKET: path("unused.sock") });
const run = (args: string[], extra = {}) => spawnSync(process.execPath, args, {
  encoding:"utf8", env:{ ...env(),...extra }, timeout:5000,
});
const service = (extra = {}) => run(["server/main.ts"], extra);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(),"profile-"));
  dir = path(".config/agent-manager");
  file = join(dir,"registry.db");
  vi.stubEnv("HOME",home);
  vi.stubEnv("AM_REGISTRY",undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home,{recursive:true,force:true});
});

it("reserves the profile before startup effects, including on an alternate port and database", () => {
  const db = reserveServiceProfile();
  try {
    const result = service({ AM_REGISTRY:path("alternate.db") });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("profile already active");
    expect(existsSync(path("alternate.db"))).toBe(false);
    expect(existsSync(join(dir,"token"))).toBe(false);
  } finally { db.close(); }
});

it("releases a running server's reservation on process death", async () => {
  const child = spawn(process.execPath,["server/main.ts"],{ env:env(),stdio:["ignore","pipe","pipe"] });
  const done = once(child,"close");
  try {
    await new Promise<void>((resolve,reject) => {
      const timer = setTimeout(() => reject(Error("server startup timeout")),9000);
      child.stdout.on("data", chunk => {
        if (String(chunk).includes("agent-manager on ")) { clearTimeout(timer); resolve(); }
      });
      child.on("close",() => { clearTimeout(timer); reject(Error("server stopped before listening")); });
    });
    expect(() => reserveServiceProfile()).toThrow(/already active/);
  } finally { child.kill("SIGKILL"); await done; }
  reserveServiceProfile().close();
},15000);

it("refuses symlinks, including the lock file, and malformed ownership state", () => {
  mkdirSync(join(dir,"writer"),{recursive:true,mode:0o700});
  const lock = join(dir,"writer","authority.db");
  writeFileSync(path("outside"),"",{mode:0o600});
  symlinkSync(path("outside"),lock);
  expect(() => reserveServiceProfile()).toThrow(/Unsafe/);
  rmSync(lock);
  rmSync(join(dir,"writer"),{ recursive:true });
  const db = reserveServiceProfile();
  db.exec("DELETE FROM writer; COMMIT");
  db.close();
  expect(() => reserveServiceProfile()).toThrow(/Missing/);
});

it("never publishes a partial profile on first-run crash", () => {
  const result = run(["--input-type=module","-e",`
    import { DatabaseSync } from "node:sqlite";
    import { reserveServiceProfile } from "./server/registryWriter.ts";
    const original = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      if (sql.includes("CREATE TABLE writer")) process.kill(process.pid,"SIGKILL");
      return original.call(this,sql);
    };
    reserveServiceProfile();
  `]);
  expect(result.signal).toBe("SIGKILL");
  expect(existsSync(join(dir,"writer"))).toBe(false);
  reserveServiceProfile().close();
});

it("publishes one usable authority in a concurrent first-run race", async () => {
  const script = `
    import { reserveServiceProfile } from "./server/registryWriter.ts";
    const db = reserveServiceProfile();
    setTimeout(()=>db.close(),250);
  `;
  const outcomes = await Promise.all(Array.from({length:4},async () => {
    const child = spawn(process.execPath,["--input-type=module","-e",script],{env:env(),stdio:"ignore"});
    const [status] = await once(child,"close");
    return status;
  }));
  expect(outcomes).toContain(0);
  reserveServiceProfile().close();
});

it("refuses symlinked config directories without touching the target", () => {
  mkdirSync(path(".config"));
  mkdirSync(path("other"));
  symlinkSync(path("other"),dir);
  expect(() => reserveServiceProfile()).toThrow(/Unsafe/);
  expect(() => lockProfile(false)).toThrow(/Unsafe/);
  expect(existsSync(path("other/writer"))).toBe(false);
});

it("rejects unsupported runtimes before checking paths or creating files", () => {
  const result = run(["--input-type=module","-e",`
    import { DatabaseSync } from "node:sqlite";
    import { sourceHold } from "./server/registryCutover.ts";
    DatabaseSync.prototype.serialize = undefined;
    sourceHold(process.env.HOME,"missing","bad");
  `]);
  expect(result.stderr).toContain("Requires SQLite serialization");
  expect(existsSync(dir)).toBe(false);
});

it("refuses standalone startup on a machine-indexed image before applying local schema", () => {
  mkdirSync(dir,{recursive:true,mode:0o700});
  const d = new DatabaseSync(file);
  try {
    d.exec("CREATE TABLE agents(machine TEXT)");
    expect(() => new Registry(file)).toThrow(/machine-scoped/);
    expect(d.prepare("SELECT name FROM sqlite_schema").all()).toEqual([{name:"agents"}]);
    expect(d.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
  } finally { d.close(); }
});

describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)("stopped source", () => {
  let backup: BackupReceipt;
  const hold = (cancelId?: string) => sourceHold(home,backup.backupDir,backup.sha256,cancelId);
  const command = (op: string,...args: string[]) => run(["scripts/hub-machine-registry.ts",op,...args]);
  beforeEach(async () => {
    const registry = new Registry(file,{cacheFile:":memory:"});
    try {
      const db = registry.getDatabase();
      db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
        ('coord','herdr','codex','codex','a','w1:p1',NULL,1,2),
        ('chat','codex-app','codex','codex-app',NULL,NULL,'a',1,2);
        INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES ('coord','chat','unread',3,'am','queued');`);
      registry.setCoordinator(registry.createWorkstream("test","chat",3).id,"coord");
      registry.transcripts.ensureMigrated();
      db.exec("INSERT INTO human_read_cursors(session_id,updated_at) VALUES('kept',5)");
      db.prepare("VACUUM INTO ?").run(path("acquisition.db"));
      db.exec("PRAGMA journal_mode=DELETE");
    } finally { registry.close(); }
    chmodSync(path("acquisition.db"),0o600);
    backup = await backupRegistry(path("acquisition.db"),path("backup"));
  });
  it("blocks stale statements, new connections and restarts until exact pre-activation cancellation", () => {
    const previous = new DatabaseSync(file);
    try {
      const stale = previous.prepare("UPDATE messages SET read_at=9 WHERE id=1");
      const args = [backup.backupDir,"--sha256",backup.sha256,home];
      const result = command("hold-source",...args);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const receipt = JSON.parse(result.stdout);
      expect(receipt.suspended).toBe(true);
      expect(JSON.parse(command("source-status").stdout).held.id).toBe(receipt.id);
      expect(() => stale.run()).toThrow(/suspended/);
      const other = new DatabaseSync(file);
      try {
        expect(() => other.exec("DELETE FROM workstreams")).toThrow(/suspended/);
        expect(() => other.exec("UPDATE workstreams SET coordinator_id=NULL")).toThrow(/suspended/);
        expect(() => other.exec("INSERT INTO status_events VALUES('chat','idle',6)")).toThrow(/suspended/);
      } finally { other.close(); }
      expect(() => new Registry(file)).toThrow(/suspended/);
      expect(service().stderr).toContain("writer suspended");
      expect(service({AM_REGISTRY:path("alternate")}).stderr).toContain("writer suspended");
      expect(existsSync(path("alternate"))).toBe(false);
      expect(existsSync(join(dir,"token"))).toBe(false);
      expect(() => hold("wrong")).toThrow(/stale/);
      expect(command("cancel-source",...args,receipt.id).status).toBe(0);
      expect(logicalStateDigest(previous)).toBe(backup.stateDigest);
      expect(previous.prepare("SELECT coordinator_id FROM workstreams").get()?.coordinator_id).toBe("coord");
      expect(stale.run().changes).toBe(1);
      reserveServiceProfile().close();
    } finally { previous.close(); }
  },15000);

  it.each([["hold","before"],["hold","after"],["cancel","before"],["cancel","after"]])(
    "recovers and retries %s when killed %s commit", (op,timing) => {
    const id = op === "cancel" ? hold().id : "";
    // Abrupt process exit skips the operator's catch and finally blocks.
    const result = run(["--input-type=module","-e",`
      import { DatabaseSync } from "node:sqlite";
      import { sourceHold } from "./server/registryCutover.ts";
      const original = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === "COMMIT") {
          if (process.argv[1] === "after") original.call(this,sql);
          process.kill(process.pid,"SIGKILL");
        }
        return original.call(this,sql);
      };
      sourceHold(process.env.HOME,process.argv[2],process.argv[3],process.argv[4] || undefined);
    `,timing,backup.backupDir,backup.sha256,id]);
    expect(result.signal).toBe("SIGKILL");
    const status = command("source-status");
    expect(status.status).toBe(0);
    const { held } = JSON.parse(status.stdout);
    const registry = new DatabaseSync(file);
    try {
      const marker = registry.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_cutover_hold'").get();
      expect(Boolean(marker)).toBe(op === "hold" ? timing === "after" : timing === "before");
      expect(Boolean(held)).toBe(Boolean(marker));
      if (held) expect(() => registry.exec("DELETE FROM messages")).toThrow(/suspended/);
      else expect(logicalStateDigest(registry)).toBe(backup.stateDigest);
    } finally { registry.close(); }
    if (held) expect(hold(held.id).suspended).toBe(false);
    const retry = hold();
    expect(hold(retry.id).suspended).toBe(false);
    reserveServiceProfile().close();
  });

  it("keeps later holds safe from old receipts", () => {
    const first = hold();
    expect(() => hold()).toThrow(/conflicting/);
    hold(first.id);
    const next = hold();
    expect(next.id).not.toBe(first.id);
    expect(() => hold(first.id)).toThrow(/stale/);
    expect(() => reserveServiceProfile()).toThrow(/suspended/);
    hold(next.id);
  });

  it("refuses active, changed and ambiguous sources", () => {
    const service = reserveServiceProfile();
    try { expect(() => hold()).toThrow(/active/); } finally { service.close(); }
    vi.stubEnv("AM_REGISTRY",file);
    expect(() => hold()).toThrow(/default/);
    vi.stubEnv("AM_REGISTRY",undefined);
    symlinkSync(backup.backupFile,file+"-journal");
    expect(() => hold()).toThrow(/sidecar/);
    rmSync(file+"-journal");
    const raw = new DatabaseSync(file);
    try { raw.exec("UPDATE messages SET read_at=4"); } finally { raw.close(); }
    expect(() => hold()).toThrow(/differs/);
    reserveServiceProfile().close();
  });

  it("rejects changed status order even when sorted values still match", async () => {
    const raw = new DatabaseSync(file);
    try {
      raw.exec("INSERT INTO status_events VALUES('chat','idle',3),('chat','stopped',3)");
      raw.prepare("VACUUM INTO ?").run(path("history.db"));
      chmodSync(path("history.db"),0o600);
      backup = await backupRegistry(path("history.db"),path("history"));
      raw.exec("DELETE FROM status_events; INSERT INTO status_events VALUES('chat','stopped',3),('chat','idle',3)");
      expect(logicalStateDigest(raw)).toBe(backup.stateDigest);
      expect(() => hold()).toThrow(/order or bytes/);
    } finally { raw.close(); }
  });

  it("refuses a detached WAL source before SQLite can create sidecars", () => {
    const raw = new DatabaseSync(file);
    try { raw.exec("PRAGMA journal_mode=WAL"); } finally { raw.close(); }
    expect(() => hold()).toThrow(/rollback-journal/);
    expect(existsSync(file+"-wal")).toBe(false);
    expect(existsSync(file+"-shm")).toBe(false);
  });

  it("does not recreate damaged profile state when a hold was active", () => {
    hold();
    const authority = join(dir,"writer","authority.db");
    writeFileSync(authority,"");
    expect(() => reserveServiceProfile()).toThrow(/schema/);
    rmSync(authority);
    expect(() => reserveServiceProfile()).toThrow();
  });

  it("cannot release when a replacement DB lacks the expected guards", () => {
    const receipt = hold();
    copyFileSync(backup.backupFile,file);
    expect(() => hold(receipt.id)).toThrow();
    expect(() => reserveServiceProfile()).toThrow(/suspended/);
  });

  it("rolls back a cancellation if the held graph or guards drifted", () => {
    const receipt = hold();
    const raw = new DatabaseSync(file);
    try {
      raw.exec("CREATE TABLE unrelated(id)");
      expect(() => hold(receipt.id)).toThrow(/guard mismatch/);
      raw.exec("DROP TABLE unrelated; DROP TRIGGER hub_cutover_delete_agents");
      expect(() => hold(receipt.id)).toThrow(/guard mismatch/);
      expect(() => raw.exec("DELETE FROM workstreams")).toThrow(/suspended/);
    } finally { raw.close(); }
    const lock = lockProfile();
    try { expect(lock.held?.id).toBe(receipt.id); } finally { lock.db.close(); }
  });
});
