import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { HubStore } from "../server/hubStore.ts";
import { migratePeerMailboxTables, setupPeerRelayDelivery } from "../server/peerMailbox.ts";
import { migrateDurableCursorTable } from "../server/transcriptStore.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { inspectGeneration, pairHub, prepareGeneration, type Generation } from "../server/offlineMachineRegistry.ts";

describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)("offline peer-enabled hub", () => {
  let root: string, primary: Generation;
  const file = (leaf: string) => join(root, leaf);
  const digest = (image: string) => createHash("sha256").update(readFileSync(image)).digest("hex");
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "offline-home-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("AM_REGISTRY", file("untouched.db"));
    const r = new Registry(file("primary.db"), { cacheFile: ":memory:" });
    try {
      r.getDatabase().exec(`PRAGMA journal_mode=DELETE;
        INSERT INTO agents(id,source,kind,external_id,created_at,last_seen_at) VALUES('desk','codex-app','codex','same',1,2)`);
      r.createWorkstream("project", null, 3);
    } finally { r.close(); }
    const backup = await backupRegistry(file("primary.db"), file("backup"));
    primary = prepareGeneration(backup.backupDir, backup.sha256, "laptop", file("primary"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  // Original M5b definition at 0627a88. ALTER TABLE adds the new columns
  // but retains the narrower delivery_mode constraint.
  const original = `CREATE TABLE peer_exchanges (
    id text primary key, workstream_id text not null, edge_key text not null,
    relationship text not null check (relationship in ('parent', 'child', 'collab')),
    link_id text, link_revision integer, from_idea_id text not null, to_idea_id text not null,
    from_agent_id text not null, to_agent_id text not null, from_idea_name text not null,
    to_idea_name text not null, text text not null,
    no_reply integer not null default 0 check (no_reply in (0, 1)),
    wake integer not null default 0 check (wake in (0, 1)),
    delivery_mode text not null check (delivery_mode in ('inbox_queued', 'pane_mailbox')),
    message_id integer, created_at integer not null)`;

  function acquire(change = "", legacy = "") {
    const r = new Registry(":memory:", { cacheFile: ":memory:" });
    const image = file("acquired.db");
    try {
      const db = r.getDatabase();
      if (legacy) {
        db.exec("DROP TABLE peer_exchanges");
        db.exec(legacy);
        migratePeerMailboxTables(db);
      }
      setupPeerRelayDelivery(db);
      migrateDurableCursorTable(db);
      db.exec(`INSERT INTO agents(id,source,kind,external_id,title,cwd,created_at,last_seen_at) VALUES
        ('desk','codex-app','codex','same','private title','/excluded/path',1,2),
        ('parent','codex-app','codex','parent-id',NULL,NULL,2,3);
        UPDATE agents SET terminal_title='private terminal', parent_id='parent' WHERE id='desk';
        INSERT INTO status_events VALUES ('desk','idle',4),('desk','recent',4);
        CREATE TABLE seats(agent_id TEXT PRIMARY KEY);
        CREATE TABLE schema_migrations(version INTEGER);
        INSERT INTO schema_migrations VALUES (1);
        INSERT INTO human_read_cursors(session_id,updated_at) VALUES ('private cursor',5);`);
      const issued = r.phoneCredentials.issue({ label:"prior access" });
      r.phoneCredentials.revoke(issued.credential.id);
      r.phoneCredentials.issue({ label:"active access" });
      if (change) db.exec(change);
      db.prepare("VACUUM INTO ?").run(image);
      chmodSync(image, 0o600);
    } finally { r.close(); }
    return { image, sha256: digest(image) };
  }

  it("pairs only identities and status from a SQLite acquisition and preserves both inputs", async () => {
    const hub = acquire();
    await expect(backupRegistry(hub.image, file("unsafe"))).rejects.toThrow(/machine-scoped/);
    const pins = [primary,hub].map(x => digest(x.image));
    const paired = JSON.parse(execFileSync(process.execPath, ["scripts/hub-machine-registry.ts","pair-hub",
      primary.image,"--sha256",primary.sha256,hub.image,"--sha256",hub.sha256,"home",file("paired")], {encoding:"utf8"}));
    expect(inspectGeneration(paired)).toMatchObject({ local:"laptop", agents:3, generation:0,
      supplement:{ machine:"home", primary:primary.sha256, secondary:hub.sha256 } });
    const data = gunzipSync(readFileSync(paired.image));
    const db = new DatabaseSync(":memory:"), source = new DatabaseSync(hub.image, { readOnly:true });
    try {
      db.deserialize(data);
      const tokens = source.prepare("SELECT token_hash FROM phone_credentials").all();
      expect(tokens).toHaveLength(2);
      for (const excluded of ["private title","private terminal","/excluded/path","private cursor","prior access","active access",
        ...tokens.map(t => String(t.token_hash))]) expect(data.includes(excluded)).toBe(false);
      expect(db.prepare("SELECT 1 FROM phone_credentials").get()).toBeUndefined();
      expect(db.prepare(`SELECT p.external_id,e.status FROM agents a JOIN agents p ON a.parent_id=p.id
        JOIN status_events e ON a.id=e.agent_id WHERE a.machine='home' AND p.machine='home'
        AND a.external_id='same' ORDER BY e.rowid`).all()).toEqual([
        {external_id:"parent-id",status:"idle"}, {external_id:"parent-id",status:"recent"}]);
      expect(db.prepare("SELECT name FROM workstreams").all()).toEqual([{name:"project"}]);
    } finally { db.close(); source.close(); }
    expect([primary,hub].map(x => digest(x.image))).toEqual(pins);
    expect(existsSync(file("untouched.db"))).toBe(false);
  });

  it.each([original, original.replace("'pane_mailbox'", "'pane_mailbox', 'pane_prompt'")])(
    "accepts upgraded peer tables and preserves distinct machine identities on reopen (%#)", ddl => {
      const hub = acquire("", ddl);
      const result = pairHub(primary, hub, "home", file("out"));
      const devices = file("devices.db");
      const store = new HubStore(devices);
      const chat = { provider:"codex-app", session:"same", pane:"codex-app:same", status:"recent", revision:"a" } as const;
      try {
        const both = [store.enroll("laptop"),store.enroll("home")];
        store.configureDirectory(result);
        for (const device of both) store.poll(device,[chat],[],() => false);
      } finally { store.close(); }
      const reopened = new HubStore(devices);
      try {
        reopened.configureDirectory(result);
        expect(reopened.currentAgent("laptop", chat.pane)).toBe("desk");
        expect(reopened.currentAgent("home", chat.pane)).toMatch(/^[0-9a-f-]{36}$/);
      } finally { reopened.close(); }
    });

  it.each([original.replace("wake in (0, 1)", "wake in (0, 2)"),
    original.replace("pane_mailbox","pane_ mailbox")])("rejects other constraint changes (%#)", ddl => {
    const hub = acquire("", ddl);
    expect(() => pairHub(primary,hub,"home",file("out"))).toThrow(/schema mismatch/);
    expect(existsSync(file("out"))).toBe(false);
  });

  it("rejects two current Herdr sessions occupying the same pane", () => {
    const hub = acquire(`UPDATE agents SET source='herdr',product='codex',kind='codex',
      agent_session=id,external_id=NULL,pane_id='w1:p1'`);
    expect(() => pairHub(primary,hub,"home",file("out"))).toThrow(/UNIQUE/);
    expect(existsSync(file("out"))).toBe(false);
  });

  it.each([
    "INSERT INTO seats VALUES('desk')",
    "UPDATE agents SET role_note='assignment'",
    "INSERT INTO messages(to_agent_id,text,sent_at,via,outcome) VALUES('desk','item',1,'am','queued')",
    "INSERT INTO status_events VALUES('missing','idle',1)",
    "UPDATE agents SET external_id='same'||char(0)||'other' WHERE id='desk'",
    "UPDATE agents SET external_id=CAST(x'80' AS TEXT) WHERE id='desk'",
    "UPDATE agents SET last_seen_at=4.5",
    "CREATE VIEW anything AS SELECT * FROM agents",
    "CREATE TRIGGER added BEFORE DELETE ON agents BEGIN SELECT 1; END",
    "CREATE TABLE hub_pair(x)",
    "DROP TABLE relay_peer_delivery",
    "ALTER TABLE relay_peer_delivery ADD COLUMN new_state TEXT",
    `INSERT INTO peer_exchanges(id,workstream_id,edge_key,relationship,from_idea_id,to_idea_id,
      from_agent_id,to_agent_id,from_idea_name,to_idea_name,text,delivery_mode,created_at)
      VALUES('x','w','edge','parent','a','b','desk','parent','a','b','body','inbox_queued',1);
      INSERT INTO relay_peer_delivery VALUES('x','home','p','digest','held')`,
    "PRAGMA foreign_keys=OFF; INSERT INTO relay_peer_delivery VALUES('pending','x','y','z','held')",
  ])("rejects unsupported state before writing (%s)", sql => {
    const hub = acquire(sql);
    expect(() => pairHub(primary,hub,"home",file("out"))).toThrow();
    expect(existsSync(file("out"))).toBe(false);
    expect(digest(hub.image)).toBe(hub.sha256);
  });

  it("refuses same origin, stale pins, live aliases, SQLite sidecars and detached WAL files", () => {
    const hub = acquire();
    const run = () => pairHub(primary,hub,"home",file("out"));
    expect(() => pairHub(primary,hub,"laptop",file("out"))).toThrow(/distinct/);
    expect(() => pairHub(primary,{ ...hub, sha256:"0".repeat(64) },"home",file("out"))).toThrow(/checksum/);
    vi.stubEnv("AM_REGISTRY", hub.image);
    expect(run).toThrow(/live registry/);
    vi.stubEnv("AM_REGISTRY", file("untouched.db"));
    writeFileSync(hub.image+"-wal","");
    expect(run).toThrow(/sidecar/);
    rmSync(hub.image+"-wal");
    const db = new DatabaseSync(hub.image);
    try { db.exec("PRAGMA journal_mode=WAL"); } finally { db.close(); }
    hub.sha256 = digest(hub.image);
    expect(run).toThrow(/rollback-journal/);
    expect(existsSync(file("out"))).toBe(false);
  });
});
