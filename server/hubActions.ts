// Only action names and request IDs arrive from devices. Targets and arguments
// live exclusively on the hub. Do not log the config, raw output or URLs.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";
import { submitPinnedBatch } from "./remoteHerdrRunner.ts";

interface Named { machine: string; name: string }
type Action = Named & (
  | { kind: "github.pr"; repo: string; number: number }
  | { kind: "browser.open"; url: string }
  | { kind: "slurm.submit"; alias: string; fingerprint: string; script: string; sha256: string }
);
const run = promisify(execFile);
const defaultFile = path.join(os.homedir(), ".config", "agent-manager", "hub-actions.json");
const actionName = /^[a-z][a-z0-9._-]{0,63}$/;
const stamp = (item: Action) => createHash("sha256").update(JSON.stringify(item)).digest("hex");

export function configuredAction(machine: string, name: string, file = defaultFile): Action {
  if (!machineName.test(machine) || typeof name !== "string" || !actionName.test(name)) throw new Error("Invalid action");
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) || st.size > 65536) throw new Error("Private action list required");
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(list)) throw new Error("Invalid action list");
  const matches = list.filter(row => row?.machine === machine && row.name === name);
  if (matches.length !== 1) throw new Error("Action not configured or ambiguous");
  const item = matches[0];
  const kind = item.kind;
  if (kind === "github.pr" && typeof item.repo === "string" &&
      /^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(item.repo) && Number.isSafeInteger(item.number) && item.number > 0) {
    return { machine, name, kind, repo: item.repo, number: item.number };
  }
  if (kind === "browser.open" && typeof item.url === "string") {
    const url = new URL(item.url);
    if (url.protocol === "https:" && !url.search && !url.hash && !url.username && !url.password) {
      return { machine, name, kind, url: url.href };
    }
  }
  if (kind === "slurm.submit" && typeof item.alias === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(item.alias)
      && typeof item.fingerprint === "string" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(item.fingerprint)
      && typeof item.script === "string" && /^\/[a-zA-Z0-9_./-]+$/.test(item.script) && !item.script.split("/").includes("..")
      && typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256)) {
    return { machine, name, kind, alias: item.alias, fingerprint: item.fingerprint, script: item.script, sha256: item.sha256 };
  }
  throw new Error("Unsupported or malformed action");
}

async function execute(item: Action) {
  switch (item.kind) {
    case "github.pr": {
      const { stdout } = await run("gh", ["api", "--hostname", "github.com", "repos/" + item.repo + "/pulls/" + item.number,
        "--jq", 'if .merged then "merged" else .state end'], { timeout: 12000, maxBuffer: 1024 });
      const state = stdout.trim();
      if (!["open", "closed", "merged"].includes(state)) throw new Error("Unexpected PR state");
      return "PR " + item.number + " " + state;
    }
    case "browser.open":
      await run("/usr/bin/open", [item.url], { timeout: 10000 });
      return "Opened on hub";
    case "slurm.submit":
      return "Job " + await submitPinnedBatch(item, item.script, item.sha256, AbortSignal.timeout(25000));
  }
}

interface RequestRow {
  id: string;
  machine: string;
  name: string;
  kind: Action["kind"];
  digest: string;
  state: string;
  created: number;
  result: string | null;
}

export class HubActions {
  private readonly db: DatabaseSync;
  private readonly config: string;
  private readonly perform: typeof execute;

  constructor(db: DatabaseSync, config = defaultFile, perform = execute) {
    this.db = db;
    this.config = config;
    this.perform = perform;
    db.exec(`CREATE TABLE IF NOT EXISTS action_requests(
      id TEXT PRIMARY KEY, machine TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
      digest TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, decided_by TEXT,
      updated INTEGER NOT NULL, result TEXT
    ); CREATE INDEX IF NOT EXISTS action_queue ON action_requests(machine,state,created);`);
  }

  private expire(now: number) {
    this.db.prepare("UPDATE action_requests SET state='expired',updated=? WHERE state='pending' AND created<=?")
      .run(now, now - 300000);
    this.db.prepare("UPDATE action_requests SET state='uncertain',updated=? WHERE state='running' AND updated<=?")
      .run(now, now - 60000);
  }

  request(machine: string, name: string, id: string, now = Date.now()) {
    if (typeof id !== "string" || !uniqueId.test(id)) throw new Error("Invalid request ID");
    this.expire(now);
    const existing = this.db.prepare("SELECT machine,name FROM action_requests WHERE id=?").get(id);
    if (existing) {
      if (existing.machine !== machine || existing.name !== name) throw new Error("Conflicting request");
      return this.status(machine, id);
    }
    // Keep old UUIDs so replaying a request can never repeat an external effect.
    // At capacity stop accepting new IDs instead of discarding replay protection.
    if (this.db.prepare("SELECT 1 FROM action_requests WHERE machine=? LIMIT 1 OFFSET 9999").get(machine)) {
      throw new Error("Machine action audit capacity reached");
    }
    const item = configuredAction(machine, name, this.config);
    const pending = this.db.prepare("SELECT count(*) AS n FROM action_requests WHERE machine=? AND state='pending'").get(machine);
    if (Number(pending?.n) >= 8) throw new Error("Too many pending requests");
    this.db.prepare("INSERT INTO action_requests VALUES(?,?,?,?,?,'pending',?,NULL,?,NULL)")
      .run(id, machine, name, item.kind, stamp(item), now, now);
    return this.status(machine, id);
  }

  status(machine: string, id: string) {
    const row = this.db.prepare("SELECT id,name,kind,state,created,result FROM action_requests WHERE machine=? AND id=?")
      .get(machine, id);
    if (!row) throw new Error("Unknown request");
    return row;
  }

  recent(machine: string, now = Date.now()) {
    this.expire(now);
    return this.db.prepare(`SELECT id,name,kind,state,created,result FROM action_requests WHERE machine=?
      ORDER BY state='pending' DESC,created DESC LIMIT 16`).all(machine);
  }

  // Show the human a bounded description of the exact pinned action. This is
  // separate from the device response, which contains no hub-only targets.
  forPhone(machine: string, now: number) {
    // Status polls must not acquire a write lock. Claims and requests still
    // persist timeouts before making any decision.
    const rows = this.db.prepare(`SELECT id,name,kind,created,result,
      CASE WHEN state='pending' AND created<=? THEN 'expired'
           WHEN state='running' AND updated<=? THEN 'uncertain'
           ELSE state END AS state
      FROM action_requests WHERE machine=? ORDER BY (state='pending' AND created>?) DESC, created DESC LIMIT 16`)
      .all(now - 300000, now - 60000, machine, now - 300000);
    return rows.map(row => {
      if (row.state !== "pending") return row;
      try {
        const item = configuredAction(machine, String(row.name), this.config);
        const saved = this.db.prepare("SELECT digest FROM action_requests WHERE id=?").get(row.id!);
        if (saved?.digest === stamp(item)) {
          const target = item.kind === "github.pr" ? item.repo + "#" + item.number :
            item.kind === "browser.open" ? item.url :
            item.alias + " · " + path.basename(item.script) + " · SHA-256 " + item.sha256;
          return { ...row, target };
        }
      } catch { /* Invalid or removed configuration cannot be approved. */ }
      return { ...row, target: null };
    });
  }

  revoke(machine: string) {
    this.db.prepare("UPDATE action_requests SET state='revoked',updated=? WHERE machine=? AND state='pending'")
      .run(Date.now(), machine);
  }

  async decide(machine: string, id: string, phone: string, approve: boolean, now = Date.now()) {
    return this.claim(machine, id, phone, approve, now)();
  }

  claim(machine: string, id: string, phone: string, approve: boolean, now = Date.now()) {
    this.expire(now);
    if (typeof id !== "string" || !uniqueId.test(id)) throw new Error("Invalid request ID");
    const row = this.db.prepare("SELECT * FROM action_requests WHERE machine=? AND id=? AND state='pending'")
      .get(machine, id) as unknown as RequestRow | undefined;
    if (!row || typeof approve !== "boolean") throw new Error("Not pending");
    const item = approve ? configuredAction(machine, row.name, this.config) : null;
    if (item && row.digest !== stamp(item)) throw new Error("Configuration changed");
    // Claim before any external call. On loss of the reply, never rerun a job.
    const claim = this.db.prepare(`UPDATE action_requests SET state=?,updated=?,decided_by=? WHERE id=? AND state='pending'`)
      .run(approve ? "running" : "denied", now, phone, id);
    if (claim.changes !== 1) throw new Error("Already handled");
    return () => this.finish(machine, id, item);
  }

  private async finish(machine: string, id: string, item: Action | null) {
    if (item) {
      let result: string | null = null;
      try { result = await this.perform(item); }
      catch { /* External command diagnostics may include confidential data. */ }
      this.db.prepare("UPDATE action_requests SET state=?,updated=?,result=? WHERE id=? AND state='running'")
        .run(result ? "completed" : "uncertain", Date.now(), result, id);
    }
    return this.status(machine, id);
  }
}
