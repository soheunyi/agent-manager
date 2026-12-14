import { createHash, randomBytes } from "node:crypto";
import { HubActions } from "./hubActions.ts";
import type { RemoteAuthority } from "./dispatch/remoteAuthority.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  allowed, machineName, parseAgent, uniqueId, validText,
  type HubAgent, type HubCommand, type HubReceipt,
} from "../shared/hubProtocol.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const offlineMs = 45000;
const commandMs = 30000;
const messageMs = 86400000;
export function openHubStore() {
  const dir = join(homedir(), ".config", "agent-manager", "hub");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return new HubStore(join(dir, "devices.db"));
}

interface Device {
  machine: string;
  received: number | null;
  agents: string;
}

export class HubStore {
  // Only a host explicitly wired to a dispatch authority can accept pulls.
  // Neither enrollment for reporting nor enabling phone control opts in.
  dispatch?: Pick<RemoteAuthority, "exchange">;
  private readonly db: DatabaseSync;
  private readonly actions: HubActions;
  constructor(file: string, actionConfig?: string) {
    this.db = new DatabaseSync(file);
    this.actions = new HubActions(this.db, actionConfig);
    this.db.exec(`
      PRAGMA busy_timeout=100;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS devices(
        machine TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, received INTEGER, agents TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS grants(
        phone TEXT NOT NULL, machine TEXT NOT NULL REFERENCES devices(machine) ON DELETE CASCADE,
        PRIMARY KEY(phone,machine)
      );
      CREATE TABLE IF NOT EXISTS commands(
        id TEXT PRIMARY KEY, phone TEXT NOT NULL, machine TEXT NOT NULL, pane TEXT NOT NULL,
        session TEXT NOT NULL, revision TEXT NOT NULL, action TEXT NOT NULL, text TEXT,
        created INTEGER NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_machine_state ON commands(machine,state);
    `);
  }

  close() { this.db.close(); }

  private write<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  enroll(machine: string) {
    if (!machineName.test(machine)) throw new Error("Invalid machine name");
    const token = "amd_" + randomBytes(32).toString("hex");
    this.db.prepare("INSERT INTO devices(machine,digest) VALUES(?,?)").run(machine, hash(token));
    return token;
  }

  grant(phone: string, machine: string) {
    if (!uniqueId.test(phone)) throw new Error("Invalid phone credential ID");
    this.db.prepare("INSERT OR IGNORE INTO grants VALUES(?,?)").run(phone, machine);
  }

  revoke(machine: string, phone?: string) {
    this.write(() => {
      const filter = phone === undefined ? "" : " AND phone=?";
      const args = phone === undefined ? [machine] : [machine, phone];
      this.db.prepare("DELETE FROM grants WHERE machine=?" + filter).run(...args);
      this.db.prepare(`UPDATE commands SET state='revoked',text=NULL,updated=? WHERE machine=? AND state IN ('queued','waiting')` + filter)
        .run(Date.now(), ...args);
      if (phone === undefined) {
        this.actions.revoke(machine);
        this.db.prepare("DELETE FROM devices WHERE machine=?").run(machine);
      }
    });
  }

  private device(token: string) {
    if (!/^amd_[a-f0-9]{64}$/.test(token)) return;
    return this.db.prepare("SELECT machine FROM devices WHERE digest=?").get(hash(token))?.machine as string | undefined;
  }

  requestAction(token: string, machine: string, name: string, id: string) {
    return this.write(() => {
      if (!machine || this.device(token) !== machine) throw new Error("Invalid device");
      return this.actions.request(machine, name, id);
    });
  }

  decideAction(phone: string, machine: string, id: string, approve: boolean) {
    // The access CLI can revoke a grant in another process. Serialize
    // authorization with the claim, then release the lock before external I/O.
    const finish = this.write(() => {
      if (!this.db.prepare("SELECT 1 FROM grants WHERE phone=? AND machine=?").get(phone, machine)) {
        throw new Error("No access");
      }
      return this.actions.claim(machine, id, phone, approve);
    });
    return finish();
  }

  private expire(now: number) {
    this.db.prepare(`UPDATE commands SET state=CASE WHEN state='claimed' THEN 'uncertain' ELSE 'expired' END,
      text=NULL, updated=? WHERE (state IN ('queued','claimed') AND updated<=?) OR (state='waiting' AND created<=?)`)
      .run(now, now - commandMs, now - messageMs);
  }

  private agents(json: string): HubAgent[] {
    const records = JSON.parse(json);
    if (!Array.isArray(records) || records.length > 256) throw new Error("Invalid saved report");
    return records.map(parseAgent);
  }

  attention(machines: readonly string[], now = Date.now(), unavailable = new Set<string>()) {
    const events: { key: string; kind: "blocked" | "unread" }[] = [];
    if (!machines.length) return events;
    const get = this.db.prepare("SELECT agents,received FROM devices WHERE machine=?");
    for (const machine of machines) {
      const row = get.get(machine);
      if (!row) continue;
      if (typeof row.received !== "number" || now - row.received >= offlineMs) {
        unavailable.add(machine);
        continue;
      }
      let agents: HubAgent[];
      try { agents = this.agents(String(row.agents)); }
      catch { unavailable.add(machine); continue; }
      for (const agent of agents) {
        if (agent.status === "blocked") {
          const key = machineKey(machine, JSON.stringify([agent.provider, agent.session, agent.revision]));
          events.push({ key, kind: "blocked" });
        }
        if (agent.unread) {
          // Activity can change the revision many times before the user reads a thread.
          const key = machineKey(machine, JSON.stringify([agent.provider, agent.session]));
          events.push({ key, kind: "unread" });
        }
      }
    }
    return events;
  }

  view(phone: string, now = Date.now()) {
    const rows = this.db.prepare("SELECT d.* FROM devices d JOIN grants USING(machine) WHERE phone=? ORDER BY machine")
      .all(phone) as unknown as Device[];
    if (!rows.length) throw new Error("No access");
    return rows.map(row => ({
      machine: row.machine, received: row.received, offline: row.received === null || now - row.received >= offlineMs,
      actions: this.actions.forPhone(row.machine, now),
      agents: this.agents(row.agents).map(agent => ({
        ...agent, key: machineKey(row.machine, agent.provider + ":" + agent.session),
      })),
      recent: this.db.prepare(`SELECT id,pane,action,created,CASE WHEN state='queued' AND created<=? THEN 'expired'
        WHEN state='waiting' AND created<=? THEN 'expired'
        WHEN state='claimed' AND updated<=? THEN 'uncertain' ELSE state END AS state
        FROM commands WHERE machine=? AND phone=? ORDER BY created DESC LIMIT 10`)
        .all(now - commandMs, now - messageMs, now - commandMs, row.machine, phone),
    }));
  }

  queue(phone: string, machine: string, command: HubCommand, now = Date.now()) {
    return this.write(() => {
      this.expire(now);
      const device = this.db.prepare("SELECT d.* FROM devices d JOIN grants USING(machine) WHERE phone=? AND machine=?")
        .get(phone, machine) as unknown as Device | undefined;
      if (!device) throw new Error("No access");
      const offline = device.received === null || now - device.received >= offlineMs;
      const agent = this.agents(device.agents).find(a => a.pane === command.pane);
      const message = command.action === "send" && (agent?.provider === "codex-app" || agent?.provider === "claude-app") &&
        agent.pane === agent.provider + ":" + agent.session;
      if (!agent || (offline && !message) || !uniqueId.test(command.id) || typeof command.id !== "string" ||
          agent.session !== command.session || agent.revision !== command.revision ||
          !allowed(agent, command.action) || (command.action === "send" ? !validText(command.text) : command.text !== undefined)) {
        throw new Error("Invalid or stale request");
      }
      if (this.db.prepare(`SELECT 1 FROM commands WHERE machine=? AND pane=? AND session=? AND revision=?
          AND (state='waiting' OR (state IN ('queued','claimed','submitted','uncertain','buffered')
            AND (updated>? OR action IN ('approve','stop'))))`).get(machine, agent.pane, agent.session, agent.revision, now - commandMs)) {
        throw new Error("Already requested");
      }
      this.db.prepare("INSERT INTO commands VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .run(command.id, phone, machine, agent.pane, agent.session, agent.revision, command.action, command.text ?? null, now, message ? "waiting" : "queued", now);
      return command.id;
    });
  }

  // The bearer chooses the machine. Never accept an asserted machine ID from a reporter.
  poll(token: string, agents: HubAgent[], receipts: HubReceipt[], phoneActive: (id: string) => boolean, now = Date.now(), expectedMachine?: string) {
    return this.write(() => {
      const machine = this.device(token);
      if (!machine || (expectedMachine !== undefined && expectedMachine !== machine) || !Array.isArray(agents) || agents.length > 256 || !Array.isArray(receipts) || receipts.length > 256) {
        throw new Error("Invalid device poll");
      }
      const clean = agents.map(parseAgent);
      const byPane = new Map(clean.map(a => [a.pane, a]));
      if (clean.length !== byPane.size) throw new Error("Duplicate pane");
      this.expire(now);
      for (const receipt of receipts) {
        if (!uniqueId.test(receipt.id) || !["submitted", "stale", "failed", "uncertain", "buffered"].includes(receipt.result)) {
          throw new Error("Invalid receipt");
        }
        this.db.prepare("UPDATE commands SET state=?,updated=? WHERE machine=? AND id=? AND state IN ('claimed','uncertain')")
          .run(receipt.result, now, machine, receipt.id);
      }
      this.db.prepare("UPDATE devices SET agents=?,received=? WHERE machine=?").run(JSON.stringify(clean), now, machine);
      const queue = this.db.prepare("SELECT * FROM commands WHERE machine=? AND state IN ('queued','waiting') ORDER BY created").all(machine) as unknown as (HubCommand & { phone: string; state: string })[];
      const commands: HubCommand[] = [];
      const lookup = new Set<string>();
      for (const { id, phone, pane, session, revision, action, text, state: previous } of queue) {
        const current = byPane.get(pane);
        const active = this.db.prepare("SELECT 1 FROM grants WHERE machine=? AND phone=?").get(machine, phone) && phoneActive(phone);
        // An app reader can be unavailable on the first poll after reconnect.
        // Never retarget an instruction if the original session changed.
        if (active && previous === "waiting" && !current) {
          // An offline chat may have aged out of the default reader window.
          // Ask for a fresh report only. Keep the command unclaimed and private.
          if (lookup.size < 256 && action === "send" &&
              (pane === "codex-app:" + session || pane === "claude-app:" + session)) lookup.add(pane);
          continue;
        }
        const fresh = current && current.session === session && current.revision === revision && allowed(current, action);
        const state = !active ? "revoked" : fresh ? "claimed" : "stale";
        // A lost reply has uncertain delivery. Never replay a key press or a prompt.
        this.db.prepare("UPDATE commands SET state=?,text=NULL,updated=? WHERE id=?").run(state, now, id);
        if (state === "claimed") commands.push({ id, pane, session, revision, action, ...(text ? { text } : {}) });
      }
      return { machine, commands, ...(lookup.size ? { lookup: [...lookup] } : {}) };
    });
  }
}
