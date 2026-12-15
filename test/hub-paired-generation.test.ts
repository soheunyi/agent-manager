import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uniqueId } from "../shared/hubProtocol.ts";
import { HubStore } from "../server/hubStore.ts";
import { inspectGeneration, pairGenerations, prepareGeneration, syncGeneration, type Generation } from "../server/offlineMachineRegistry.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";

describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)("two registry origins", () => {
  let root: string;
  const path = (leaf: string) => join(root, leaf);
  const cleanup: (() => void)[] = [];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "paired-hub-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("AM_REGISTRY", path("untouched.db"));
  });
  afterEach(() => {
    for (const close of cleanup.splice(0).reverse()) close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function seed(machine: string, change = "", name = machine) {
    const file = path(name + ".db");
    const registry = new Registry(file, { cacheFile: ":memory:" });
    const db = registry.getDatabase();
    try {
      db.exec(`PRAGMA journal_mode=DELETE;
        INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
        ('desk','codex-app','codex','codex-app',NULL,NULL,'same',1,2),
        ('pane','herdr','codex','codex','same','w1:p1',NULL,1,2);
        UPDATE agents SET parent_id='pane' WHERE id='desk';
        INSERT INTO status_events VALUES('pane','idle',2);
        INSERT INTO status_events VALUES('desk','recent',3);`);
      db.prepare("INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES('pane','desk',?,4,'am','queued')")
        .run(machine + " message");
      if (name === "laptop") {
        const ws = registry.createWorkstream("synthetic", "desk", 4);
        registry.setCoordinator(ws.id, "pane");
        registry.addIdea(ws.id, "idea", "", "user", false);
      } else {
        db.exec("UPDATE agents SET title='excluded title',cwd='/private/source'");
        const revoked = registry.phoneCredentials.issue({ label: "excluded revoked" });
        registry.phoneCredentials.revoke(revoked.credential.id);
        registry.phoneCredentials.issue({ label: "excluded active" });
      }
      if (change) db.exec(change);
    } finally { registry.close(); }
    const backup = await backupRegistry(file, path(name + "-backup"));
    return prepareGeneration(backup.backupDir, backup.sha256, machine, path(name + "-zero"));
  }

  function inspect(input: Generation) {
    const db = new DatabaseSync(":memory:");
    cleanup.push(() => db.close());
    db.deserialize(gunzipSync(readFileSync(input.image)));
    return db;
  }
  function store() {
    const hub = new HubStore(path("devices.db"));
    cleanup.push(() => hub.close());
    return hub;
  }

  it("preserves scoped sender, recipient, parent, original message number and one coordinator through a restart", async () => {
    const a = await seed("laptop"), b = await seed("hub");
    const originals = [a,b].map(x => readFileSync(x.image));
    const zero = JSON.parse(execFileSync(process.execPath, ["scripts/hub-machine-registry.ts","pair",
      a.image,"--sha256",a.sha256,b.image,"--sha256",b.sha256,path("merged")], { encoding: "utf8" }));
    expect(inspectGeneration(zero)).toMatchObject({ local: "laptop", agents: 4, generation: 0,
      supplement: { machine: "hub", primary: a.sha256, secondary: b.sha256 } });
    expect(statSync(zero.image).mode & 0o777).toBe(0o600);
    const dump = gunzipSync(readFileSync(zero.image));
    for (const excluded of ["excluded title","/private/source","excluded active","excluded revoked"])
      expect(dump.includes(excluded)).toBe(false);
    const db = inspect(zero);
    expect(db.prepare("SELECT COUNT(*) n FROM phone_credentials").get()?.n).toBe(0);
    expect(db.prepare("SELECT coordinator_id,main_agent_id FROM workstreams").all())
      .toEqual([{ coordinator_id: "pane", main_agent_id: "desk" }]);
    const get = (machine: string, original: string) => db.prepare(
      "SELECT agent_id FROM hub_origin_agents WHERE machine=? AND original=?").get(machine, original)!.agent_id;
    const otherPane = get("hub","pane"), otherDesk = get("hub","desk");
    expect(new Set(["pane","desk",otherPane,otherDesk]).size).toBe(4);
    for (const mapped of [otherPane, otherDesk]) {
      expect(mapped).toMatch(uniqueId);
      expect(mapped).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    }
    const history = (db: DatabaseSync) => db.prepare(`SELECT p.machine,p.original,m.id,m.text,m.read_at,
        f.agent_id AS sender,t.agent_id AS recipient,a.parent_id FROM hub_origin_messages p
      JOIN messages m ON m.id=p.message_id
      JOIN hub_origin_agents f ON f.agent_id=m.from_agent_id AND f.machine=p.machine
      JOIN hub_origin_agents t ON t.agent_id=m.to_agent_id AND t.machine=p.machine
      JOIN agents a ON a.id=t.agent_id ORDER BY m.id`).all();
    expect(history(db)).toEqual([
      { machine:"laptop",original:1,id:1,text:"laptop message",read_at:null,sender:"pane",recipient:"desk",parent_id:"pane" },
      { machine:"hub",original:1,id:2,text:"hub message",read_at:null,sender:otherPane,recipient:otherDesk,parent_id:otherPane },
    ]);
    const hub = store();
    const laptop = hub.enroll("laptop");
    expect(() => hub.configureDirectory(zero)).toThrow(/not enrolled/);
    const home = hub.enroll("hub");
    hub.configureDirectory(zero);
    const pane = { provider:"codex",pane:"w1:p1",session:"same",revision:"r1",status:"idle" } as const;
    const chat = { ...pane, provider:"codex-app",pane:"codex-app:same",status:"recent" } as const;
    for (const token of [laptop,home]) hub.poll(token, [pane,chat], [], () => false);
    const reopened = store();
    reopened.configureDirectory(zero);
    expect(reopened.currentAgent("laptop", pane.pane)).toBe("pane");
    expect(reopened.currentAgent("hub", pane.pane)).toBe(otherPane);
    expect(reopened.currentAgent("laptop", chat.pane)).toBe("desk");
    expect(reopened.currentAgent("hub", chat.pane)).toBe(otherDesk);
    const one = syncGeneration(zero, path("next"), reopened, "hub");
    expect(history(inspect(one))).toEqual(history(db));
    expect(() => pairGenerations(one,b,path("refused"))).toThrow();
    expect(() => pairGenerations(zero,b,path("again"))).toThrow();
    expect(() => pairGenerations(a,b,path("merged"))).toThrow();
    for (const [i,input] of [a,b].entries()) expect(readFileSync(input.image).equals(originals[i]!)).toBe(true);
    expect(existsSync(path("untouched.db"))).toBe(false);
  },15000);

  it("refuses an incorrect pin, the same origin, an independent graph or a phone-bearing primary", async () => {
    const a = await seed("laptop"), b = await seed("hub"), duplicate = await seed("laptop","","other");
    expect(() => pairGenerations(a,{ ...b,sha256:"f".repeat(64) },path("bad"))).toThrow(/checksum/);
    expect(() => pairGenerations(a,a,path("bad"))).toThrow();
    expect(() => pairGenerations(a,duplicate,path("bad"))).toThrow(/distinct/);
    expect(() => pairGenerations(b,a,path("bad"))).toThrow(/phone/);
    const separate = await seed("second","INSERT INTO workstreams(id,name,created_at) VALUES('other','team',3)");
    expect(() => pairGenerations(a,separate,path("bad"))).toThrow(/workflow/);
    expect(existsSync(path("bad"))).toBe(false);
  });

  it("replays the same mapping without attaching an old primary reference to a secondary agent", async () => {
    const a = await seed("laptop", "UPDATE workstreams SET main_agent_id='old-native'");
    const b = await seed("hub", `
      INSERT INTO agents(id,source,kind,external_id,created_at,last_seen_at)
        VALUES('old-native','codex-app','codex','other',1,2);
      INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome,read_at)
        VALUES(NULL,'old-native','existing',1,'web','queued',3);`);
    const first = pairGenerations(a,b,path("merged"));
    const second = pairGenerations(a,b,path("repeat"));
    const ids = (input: Generation) => inspect(input).prepare(
      "SELECT * FROM hub_origin_agents ORDER BY machine,original").all();
    expect(ids(first)).toEqual(ids(second));
    const db = inspect(first);
    expect(db.prepare("SELECT 1 FROM agents WHERE id='old-native'").get()).toBeUndefined();
    expect(db.prepare(`SELECT m.read_at,m.from_agent_id FROM messages m JOIN hub_origin_agents a
      ON m.to_agent_id=a.agent_id WHERE a.machine='hub' AND a.original='old-native'`).all())
      .toEqual([{ read_at: 3, from_agent_id: null }]);
    // A receipt address must include the origin even if both old message IDs are 1.
    expect(db.prepare(`UPDATE messages SET read_at=4 WHERE id=(
      SELECT message_id FROM hub_origin_messages WHERE machine='laptop' AND original=1)`).run().changes).toBe(1);
    expect(db.prepare(`SELECT m.text FROM messages m JOIN hub_origin_messages p ON p.message_id=m.id
      WHERE p.machine='hub' AND p.original=1 AND m.read_at IS NULL`).all()).toEqual([{ text:"hub message" }]);
  });

  it("never attaches an orphaned dispatch profile to an incoming ID", async () => {
    const a = await seed("laptop"), b = await seed("hub");
    const paired = inspect(pairGenerations(a,b,path("first")));
    const mapped = paired.prepare("SELECT agent_id FROM hub_origin_agents WHERE original='desk' AND machine='hub'").get()!.agent_id;
    const old = await seed("other", `DELETE FROM phone_credentials;
      INSERT INTO dispatch_profiles(agent_id,args) VALUES('${mapped}','[]')`);
    expect(() => pairGenerations(old,b,path("bad"))).toThrow(/Ambiguous secondary/);
    expect(existsSync(path("bad"))).toBe(false);
  });

  it.each([
    "UPDATE messages SET from_agent_id='unknown'",
    "UPDATE messages SET to_agent_id='desk'||char(0)||'collision'",
    "UPDATE messages SET via='peer-mailbox'",
    "UPDATE status_events SET agent_id='unknown'",
    "CREATE TABLE seats(agent_id TEXT); INSERT INTO seats VALUES('desk')",
    "UPDATE agents SET role='coordinator'",
    "UPDATE messages SET id=-1",
  ])("rejects ambiguous or unsupported incoming state before writing a new image: %s", async sql => {
    const a = await seed("laptop"), b = await seed("hub",sql);
    expect(() => pairGenerations(a,b,path("bad"))).toThrow();
    expect(existsSync(path("bad"))).toBe(false);
  });
});
