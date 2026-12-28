import { createHash, randomBytes } from "node:crypto";
import type { HubPeerRelay } from "./hubPeerRelay.ts";
import { checkLinked, sharedChats, shareChats, unshareChats, WantedChats, type LocalChats } from "./hubChats.ts";
import { pausedChats, setupRelayChats, relayChatPane, relayEnrollmentFilter, type RelayChat } from "./hubRelayChats.ts";
import { HubActions } from "./hubActions.ts";
import type { RemoteAuthority } from "./dispatch/remoteAuthority.ts";
import { currentDirectoryAgent, directoryPin, installDirectory } from "./machineDirectory.ts";
import type { Generation } from "./offlineMachineRegistry.ts";
import { applyMachineReport, enrollmentKey, projectDevicePoll } from "./machineRegistry.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, writeFileSync } from "node:fs";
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
const ideaMessageMs = 7 * messageMs;
const pendingIdeasPerPhone = 32;
export function openHubStore() {
  const dir = join(homedir(), ".config", "agent-manager", "hub");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return new HubStore(join(dir, "devices.db"), { relayFile: join(dir, "relay-owners.db") });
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
  // Only a mounted graph with a separately pinned return enrollment.
  returnedPeer?: (token: string, request: unknown) => unknown;
  // The registry owns this adapter. A standalone controller has no peer mail.
  peerRelay?: Pick<HubPeerRelay, "poll"> & Partial<Pick<HubPeerRelay, "idle" | "pickups">>;
  // Titles and places of the hub's own chats, read when a viewer asks.
  localChats?: LocalChats;
  private readonly wanted = new WantedChats();
  private readonly db: DatabaseSync;
  private readonly actions: HubActions;
  private directorySeed?: string;
  private readonly lastLookup = new Map<string, string>();
  // A string always means the existing action catalog. Only an explicitly
  // named ownership database may be opened for writing as SQLite.
  constructor(file: string, actionConfig?: string | { relayFile: string; actionConfig?: string }) {
    const files = typeof actionConfig === "object" ? actionConfig : { actionConfig, relayFile: ":memory:" };
    this.db = new DatabaseSync(file);
    this.actions = new HubActions(this.db, files.actionConfig);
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
      CREATE TABLE IF NOT EXISTS idea_message_ids(
        id TEXT PRIMARY KEY REFERENCES commands(id), idea TEXT NOT NULL, digest TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_machine_state ON commands(machine,state);
    `);
    this.db.prepare("ATTACH DATABASE ? AS relay").run(files.relayFile);
    setupRelayChats(this.db, "relay");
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

  // Separate operator opt-in. Normal CLI handles may still revoke access,
  // but a second, unconfigured listener cannot bypass the directory.
  configureDirectory(seed?: Generation) {
    this.directorySeed = this.write(() => {
      if (seed) return installDirectory(this.db, seed);
      if (directoryPin(this.db)) throw new Error("Machine directory requires the original seed pin");
      return undefined;
    });
  }

  currentAgent(machine: string, pane: string) {
    return this.write(() => {
      if (!this.directorySeed || directoryPin(this.db) !== this.directorySeed) return;
      return currentDirectoryAgent(this.db, machine, pane);
    });
  }

  enroll(machine: string) {
    return this.issueDevice(machine);
  }

  enrollToFile(machine: string, target: string) {
    if (!target) throw new Error("Expected a new device token file");
    this.issueDevice(machine, target);
  }

  private issueDevice(machine: string, target?: string) {
    if (!machineName.test(machine)) throw new Error("Invalid machine name");
    const token = "amd_" + randomBytes(32).toString("hex");
    this.write(() => {
      const digest = hash(token);
      if (directoryPin(this.db)) {
        if (this.db.prepare("SELECT 1 FROM directory_machines WHERE machine=?").get(machine))
          throw new Error("Machine directory reserves this enrollment");
        this.db.prepare("INSERT INTO directory_machines VALUES(?,?)").run(machine, enrollmentKey(digest));
      }
      this.db.prepare("INSERT INTO devices(machine,digest) VALUES(?,?)").run(machine, digest);
      // A failed exclusive create or flush rolls back both reservations.
      // If commit later fails, preserve the unused file. Never unlink by path.
      if (target) writeFileSync(target, token + "\n", { mode: 0o600, flag: "wx", flush: true });
    });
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
    if (phone === undefined) this.lastLookup.delete(machine);
  }

  shareChats(machine: string, viewer: string) {
    this.write(() => shareChats(this.db, machine, viewer));
  }

  unshareChats(machine: string, viewer: string) {
    this.write(() => unshareChats(this.db, machine, viewer));
  }

  // The bearer names the viewer. It reads committed reports of machines shared
  // with it, and changes only which quiet chats the next reports include.
  chats(token: string, machine: string, linked: unknown, now = Date.now(), home = process.env.AM_HUB_LOCAL_ENROLLMENT) {
    if (!machine || this.device(token) !== machine) throw new Error("Invalid device");
    // A question without the list, as from the command line, keeps what the viewer's server asked for.
    if (linked !== undefined) this.wanted.set(machine, checkLinked(linked), now);
    return sharedChats(this.db, machine, this.localChats?.() ?? new Map(), now, home);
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

  expire(now: number) {
    this.db.prepare(`UPDATE commands SET state=CASE WHEN state='claimed' THEN 'uncertain' ELSE 'expired' END,
      text=NULL, updated=? WHERE (state IN ('queued','claimed') AND updated<=?) OR
        (state='waiting' AND created<=CASE WHEN revision='' THEN ? ELSE ? END)`)
      .run(now, now - commandMs, now - ideaMessageMs, now - messageMs);
  }

  // Trusted local caller only. Read a committed poll, never the incoming request.
  // The reporter cannot choose a registry, override the receipt time or transfer a grant.
  syncRegistry(registry: DatabaseSync, machine: string) {
    if (typeof machine !== "string" || !machineName.test(machine) ||
        this.db.prepare("PRAGMA database_list").all().some(row => row.file !== "")) {
      throw new Error("Expected a disposable device store and valid machine");
    }
    return this.write(() => this.copyReceipt(registry, machine));
  }

  // Explicit offline export only. A single SELECT sees one committed device
  // row. No BEGIN IMMEDIATE, writes, attached grants or ownership state.
  syncOfflineSnapshot(registry: DatabaseSync, machine: string) {
    if (this.db.isTransaction || typeof machine !== "string" || !machineName.test(machine)) {
      throw new Error("Expected committed device store and valid machine");
    }
    return this.copyReceipt(registry, machine);
  }

  private copyReceipt(registry: DatabaseSync, machine: string) {
    const device = this.db.prepare("SELECT machine,digest,received,agents FROM devices WHERE machine=?")
      .get(machine) as (Device & { digest: string }) | undefined;
    if (!device) throw new Error("Machine is not enrolled");
    return applyMachineReport(registry, {
      machine: device.machine, enrollment: enrollmentKey(device.digest),
      received: device.received, agents: this.agents(device.agents),
    });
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
      .all(phone) as unknown as (Device & { digest: string })[];
    if (!rows.length) throw new Error("No access");
    return rows.map(row => ({
      machine: row.machine, received: row.received, offline: row.received === null || now - row.received >= offlineMs,
      actions: this.actions.forPhone(row.machine, now),
      agents: this.agents(row.agents).map(agent => ({
        ...agent, key: machineKey(row.machine, agent.provider + ":" + agent.session),
      })),
      ideas: (this.db.prepare("SELECT idea,pane,binding FROM relay.active_relay_chats WHERE machine=? ORDER BY idea")
        .all(row.machine) as Pick<RelayChat, "idea" | "pane" | "binding">[])
        .filter(relayEnrollmentFilter(this.db, "relay", row.digest))
        .map(({ idea, pane }) => ({ idea, pane })),
      recent: this.db.prepare(`SELECT id,pane,action,created,CASE WHEN state='queued' AND created<=? THEN 'expired'
        WHEN state='waiting' AND created<=CASE WHEN revision='' THEN ? ELSE ? END THEN 'expired'
        WHEN state='claimed' AND updated<=? THEN 'uncertain' ELSE state END AS state
        FROM commands WHERE machine=? AND phone=? ORDER BY created DESC LIMIT 10`)
        .all(now - commandMs, now - ideaMessageMs, now - messageMs, now - commandMs, row.machine, phone),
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

  // Pin idea mail to its machine and native chat at enqueue. An empty revision denotes
  // a session-addressed send awaiting the recipient's next authenticated report.
  queueIdea(phone: string, idea: string, id: string, text: string, now = Date.now()) {
    if (typeof idea !== "string" || !uniqueId.test(idea) || typeof id !== "string" || !uniqueId.test(id) || !validText(text)) {
      throw new Error("Expected an idea, message ID and text.");
    }
    return this.write(() => {
      this.expire(now);
      const previous = this.db.prepare(`SELECT c.phone,c.machine,m.idea,m.digest FROM commands c
        JOIN idea_message_ids m ON c.id=m.id WHERE c.id=?`).get(id);
      if (previous) {
        if (previous.phone !== phone || previous.idea !== idea || previous.digest !== hash(text) ||
            !this.db.prepare("SELECT 1 FROM grants WHERE phone=? AND machine=?").get(phone, previous.machine!)) {
          throw new Error("Message ID unavailable.");
        }
        return id;
      }
      const pending = this.db.prepare("SELECT count(*) AS n FROM commands WHERE phone=? AND state='waiting' AND revision=''").get(phone);
      if (Number(pending?.n) >= pendingIdeasPerPhone) throw new Error("Pending idea message limit reached.");
      const route = this.db.prepare(`SELECT r.machine,r.pane,r.binding,d.digest FROM relay.active_relay_chats r
        JOIN grants g ON g.machine=r.machine JOIN devices d ON d.machine=r.machine
        WHERE g.phone=? AND r.idea=?`).get(phone, idea);
      if (typeof route?.pane !== "string" || !relayChatPane.test(route.pane) ||
          typeof route.binding !== "string" || typeof route.digest !== "string" ||
          !relayEnrollmentFilter(this.db, "relay", route.digest)({ binding: route.binding, pane: route.pane }))
        throw new Error("No accessible active chat.");
      const session = route.pane.slice(route.pane.indexOf(":") + 1);
      this.db.prepare("INSERT INTO commands VALUES(?,?,?,?,?,'','send',?,?,'waiting',?)")
        .run(id, phone, route.machine!, route.pane, session, text, now, now);
      this.db.prepare("INSERT INTO idea_message_ids VALUES(?,?,?)").run(id, idea, hash(text));
      return id;
    });
  }

  // The bearer chooses the machine. Never accept an asserted machine ID from a reporter.
  poll(token: string, agents: HubAgent[], receipts: HubReceipt[], phoneActive: (id: string) => boolean, now = Date.now(), expectedMachine?: string) {
    const result = this.write(() => {
      const machine = this.device(token);
      if (!machine || (expectedMachine !== undefined && expectedMachine !== machine) || !Array.isArray(agents) || agents.length > 256 || !Array.isArray(receipts) || receipts.length > 256) {
        throw new Error("Invalid device poll");
      }
      if (directoryPin(this.db) !== this.directorySeed) throw new Error("Machine directory configuration changed");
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
      if (this.directorySeed) projectDevicePoll(this.db, machine, this.directorySeed);
      // The operator pauses the source before transferring ownership. Keep mail
      // pinned but do not wake that chat while neither side can edit the tree.
      const queue = this.db.prepare(`SELECT c.* FROM commands c WHERE c.machine=? AND c.state IN ('queued','waiting')
        AND (c.action<>'send' OR NOT EXISTS (SELECT 1 FROM (${pausedChats(this.db, "relay")}) p
          WHERE p.machine=c.machine AND p.pane=c.pane)) ORDER BY c.created,c.rowid`)
        .all(machine) as unknown as (HubCommand & { phone: string; state: string })[];
      const commands: HubCommand[] = [];
      const lookup = this.wanted.of(this.db, machine, now);
      for (const { id, phone, pane, session, revision, action, text, state: previous } of queue) {
        const current = byPane.get(pane);
        const active = this.db.prepare("SELECT 1 FROM grants WHERE machine=? AND phone=?").get(machine, phone) && phoneActive(phone);
        // An app reader can be unavailable on the first poll after reconnect.
        // Never retarget an instruction if the original session changed.
        if (active && previous === "waiting" && !current) {
          // An offline chat may have aged out of the default reader window.
          // Ask for a fresh report only. Keep the command unclaimed and private.
          if (action === "send" &&
              (pane === "codex-app:" + session || pane === "claude-app:" + session)) lookup.add(pane);
          continue;
        }
        const sessionMail = revision === "" && previous === "waiting" && action === "send" && relayChatPane.test(pane);
        const observed = sessionMail && current && current.pane === current.provider + ":" + session ? current.revision : revision;
        const fresh = current && current.session === session && current.revision === observed && allowed(current, action);
        // Both idea and direct mail wait for a fresh report after another
        // command for this chat. Preserve the direct message's pinned revision.
        if (active && fresh && previous === "waiting" && commands.some(command => command.pane === pane)) continue;
        if (active && fresh && commands.length >= 256) continue;
        const state = !active ? "revoked" : fresh ? "claimed" : "stale";
        // A lost reply has uncertain delivery. Never replay a key press or a prompt.
        this.db.prepare("UPDATE commands SET state=?,text=NULL,updated=? WHERE id=?").run(state, now, id);
        if (state === "claimed") commands.push({ id, pane, session, revision: current!.revision, action, ...(text ? { text } : {}) });
      }
      return { machine, commands, lookup: [...lookup] };
    });
    // Rotate only the discovery hints, never the delivery queue. A missing
    // recipient can stay queued for days. Resume even if the last pane left.
    const { machine, commands, lookup } = result;
    if (lookup.length <= 256) {
      this.lastLookup.delete(machine);
      return { machine, commands, ...(lookup.length ? { lookup } : {}) };
    }
    lookup.sort();
    const last = this.lastLookup.get(machine) ?? "";
    const start = Math.max(0, lookup.findIndex(pane => pane > last));
    const page = lookup.slice(start, start + 256);
    if (page.length < 256) page.push(...lookup.slice(0, 256 - page.length));
    this.lastLookup.set(machine, page.at(-1)!);
    return { machine, commands, lookup: page };
  }
}
