// Server-local bridge from authenticated HubStore reports into the scoped
// registry. No endpoint takes registry IDs or a target machine from a client.
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { machineName, paneName, parseAgent, type HubAgent } from "../shared/hubProtocol.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { matchReportIdentity } from "./machineLookup.ts";
import { herdrProduct } from "./snapshot.ts";

export type MachineReport = { machine: string; enrollment: string; received: number | null; agents: HubAgent[] };
export type MachineReportResult = {
  machine: string;
  received: number;
  offline: boolean;
  agents: { id: string; key: string; status: HubAgent["status"]; revision: string }[];
};

// The same connection also backs Registry. Refuse legacy pane-wide reads and
// sweeps for the entire lifetime of its temporary multi-machine indexes, and
// for any persistent machine-scoped registry opened after restart.
const scoped = new WeakSet<DatabaseSync>();
const machineScopedCache = new WeakMap<DatabaseSync, boolean>();

export function isMachineScopedSchema(db: DatabaseSync): boolean {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('hub_machine_registry','hub_report_cursors') LIMIT 1",
      )
      .get()
  ) {
    return true;
  }
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE name='machine' LIMIT 1").get());
}

export function withReportScope<T>(db: DatabaseSync, run: () => T): T {
  if (scoped.has(db) || !db.isTransaction) throw new Error("Invalid report scope");
  scoped.add(db);
  try {
    const result = run();
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new Error("Synchronous scope required");
    return result;
  } finally {
    scoped.delete(db);
  }
}

export function requireLocalRegistry(db: DatabaseSync) {
  if (scoped.has(db)) throw new Error("Use a machine-scoped identity");
  let machineScoped = machineScopedCache.get(db);
  if (machineScoped === undefined) {
    machineScoped = isMachineScopedSchema(db);
    machineScopedCache.set(db, machineScoped);
  }
  if (machineScoped) throw new Error("Use a machine-scoped identity");
}

function identity(report: HubAgent) {
  const { pane, provider, session } = report;
  const desktop = ["codex-app", "claude-app", "agy-app"].includes(provider);
  // The global key prefix is also used by temporary panes and historical
  // records. Only known Herdr providers can supply a product namespace.
  if (!desktop && !["codex", "claude", "agy", "agy-cli"].includes(provider)) {
    throw new Error("Unsupported report identity");
  }
  const product = desktop ? provider : herdrProduct(provider);
  if (!product || (desktop ? pane !== provider + ":" + session : !paneName.test(pane))) {
    throw new Error("Unsupported report identity");
  }
  return { desktop, product, native: product + ":" + session };
}

function conflict(): never {
  throw new Error("Unverified registry identity");
}

// Each positive pane observation displaces only a verified previous occupant.
// Being displaced is not proof of exit. Keep the session ID and every link.
function detachOccupant(db: DatabaseSync, machine: string, report: HubAgent, received: number) {
  const rows = db
    .prepare(
      `SELECT id, kind, agent_session, last_seen_at FROM agents
    WHERE machine=? AND source='herdr' AND pane_id=? AND ended_at IS NULL LIMIT 2`,
    )
    .all(machine, report.pane);
  const old = rows[0];
  if (!old) return;
  if (
    rows.length !== 1 ||
    typeof old.kind !== "string" ||
    typeof old.agent_session !== "string" ||
    typeof old.last_seen_at !== "number" ||
    old.last_seen_at > received
  )
    conflict();
  const previous = { ...report, provider: old.kind, session: old.agent_session };
  if (typeof old.id !== "string" || matchReportIdentity(db, machine, previous) !== old.id) conflict();
  db.prepare("UPDATE agents SET pane_id=NULL WHERE id=? AND machine=?").run(old.id, machine);
}

function record(db: DatabaseSync, machine: string, received: number, report: HubAgent) {
  const { desktop, product, native } = identity(report);
  const key = machineKey(machine, native);
  const previous = db
    .prepare(
      `SELECT a.id,a.machine,a.source,a.external_id,a.product,a.kind,a.agent_session,a.pane_id,
      a.session_unknown,a.last_seen_at,a.ended_at,k.local_key,k.machine AS mapped_machine
    FROM hub_agent_keys k JOIN agents a ON k.agent_id=a.id WHERE k.global_key=?`,
    )
    .get(key);
  const source = desktop ? report.provider : "herdr";
  const kind = desktop ? report.provider.slice(0, -4) : report.provider;
  const pane = desktop ? null : report.pane;
  const external = desktop ? report.session : null;
  const session = desktop ? null : report.session;
  if (
    previous &&
    (previous.machine !== machine ||
      previous.mapped_machine !== machine ||
      previous.local_key !== native ||
      previous.source !== source ||
      previous.external_id !== external ||
      previous.agent_session !== session ||
      previous.session_unknown !== 0 ||
      typeof previous.kind !== "string" ||
      (desktop ? previous.kind !== kind || previous.pane_id !== null : herdrProduct(previous.kind) !== product) ||
      (previous.product !== null && previous.product !== product) ||
      typeof previous.last_seen_at !== "number" ||
      previous.last_seen_at > received ||
      (previous.ended_at !== null && (typeof previous.ended_at !== "number" || previous.ended_at > received)))
  )
    conflict();

  const id = previous ? previous.id : randomUUID();
  if (typeof id !== "string" || !id) conflict();
  if (report.status === "stopped") {
    // A later stop for an old pane must never stop its replacement.
    if (
      !previous ||
      previous.pane_id !== pane ||
      (previous.ended_at === null && matchReportIdentity(db, machine, { ...report, status: "idle" }) !== id)
    )
      conflict();
    db.prepare("UPDATE agents SET ended_at=coalesce(ended_at,?),last_seen_at=? WHERE id=? AND machine=?").run(
      received,
      received,
      id,
      machine,
    );
  } else {
    // An ended row retains its last pane even if another live agent took it.
    if (!desktop && (!previous || previous.pane_id !== pane || previous.ended_at !== null)) {
      if (
        previous &&
        previous.ended_at === null &&
        previous.pane_id !== null &&
        (typeof previous.pane_id !== "string" ||
          matchReportIdentity(db, machine, { ...report, pane: previous.pane_id }) !== id)
      )
        conflict();
      detachOccupant(db, machine, report, received);
    }
    if (!previous) {
      db.prepare(
        `INSERT INTO agents(id,machine,source,kind,product,external_id,agent_session,pane_id,created_at,last_seen_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
      ).run(id, machine, source, kind, product, external, session, pane, received, received);
      db.prepare("INSERT INTO hub_agent_keys(agent_id,machine,local_key,global_key) VALUES(?,?,?,?)").run(
        id,
        machine,
        native,
        key,
      );
    } else {
      db.prepare("UPDATE agents SET last_seen_at=?,pane_id=?,ended_at=NULL WHERE machine=? AND id=?").run(
        received,
        pane,
        machine,
        id,
      );
    }
    if (matchReportIdentity(db, machine, report) !== id) conflict();
  }
  const last = db
    .prepare("SELECT status,at FROM status_events WHERE agent_id=? ORDER BY at DESC,rowid DESC LIMIT 1")
    .get(id);
  if (last && (typeof last.at !== "number" || last.at > received)) conflict();
  if (last?.status !== report.status)
    db.prepare("INSERT INTO status_events(agent_id,status,at) VALUES(?,?,?)").run(id, report.status, received);
  return { id, key, status: report.status, revision: report.revision };
}

function reconcileMachineReport(
  db: DatabaseSync,
  report: MachineReport,
  options: { now?: number; rejectStale?: boolean } = {},
): MachineReportResult {
  const { machine, enrollment, received } = report;
  if (
    typeof machine !== "string" ||
    !machineName.test(machine) ||
    typeof enrollment !== "string" ||
    !/^[a-f0-9]{64}$/.test(enrollment)
  )
    throw new Error("Invalid report origin");
  const prior = db
    .prepare("SELECT enrollment,received,fingerprint FROM hub_report_cursors WHERE machine=?")
    .get(machine);
  if (prior && prior.enrollment !== enrollment) throw new Error("Device enrollment changed");
  if (received === null || !Number.isSafeInteger(received) || received < 0) throw new Error("Missing device receipt");
  const now = options.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid receive clock");
  const age = now - received;
  if (age < 0 || (prior && Number(prior.received) > received)) throw new Error("Out-of-order device receipt");
  const offline = age >= 45_000;
  if (report.agents.length > 256) throw new Error("Oversized device report");
  const agents = report.agents.map(parseAgent);
  const panes = new Set<string>(),
    identities = new Set<string>();
  for (const agent of agents) {
    const { native } = identity(agent);
    if (panes.has(agent.pane) || identities.has(native)) throw new Error("Ambiguous device report");
    panes.add(agent.pane);
    identities.add(native);
  }
  // Do not retain prompt, result, title or path data in this registry.
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(agents.map((a) => [a.pane, a.provider, a.session, a.status, a.revision])))
    .digest("hex");
  if (prior?.received === received && prior.fingerprint !== fingerprint) throw new Error("Conflicting device receipt");
  if (offline && options.rejectStale) throw new Error("Stale device receipt");
  db.exec("SAVEPOINT device_report");
  try {
    // Reports can be truncated or lack a reader. Never sweep omitted agents.
    // Pin even an offline first receipt, without applying stale observations.
    const visible = offline
      ? []
      : agents.filter((a) => a.status !== "unknown").map((a) => record(db, machine, received, a));
    db.prepare(
      `INSERT INTO hub_report_cursors(machine,enrollment,received,fingerprint) VALUES(?,?,?,?)
      ON CONFLICT(machine) DO UPDATE SET received=excluded.received,fingerprint=excluded.fingerprint`,
    ).run(machine, enrollment, received, fingerprint);
    db.exec("RELEASE device_report");
    return { machine, received, offline, agents: visible };
  } catch (error) {
    db.exec("ROLLBACK TO device_report; RELEASE device_report");
    throw error;
  }
}

export function applyMachineReport(db: DatabaseSync, report: MachineReport): MachineReportResult {
  if (
    !scoped.has(db) ||
    !db.isTransaction ||
    db
      .prepare("PRAGMA database_list")
      .all()
      .some((row) => row.file !== "" || !["main", "temp"].includes(String(row.name)))
  ) {
    throw new Error("Expected disposable scoped registry");
  }
  return reconcileMachineReport(db, report);
}

export function applyPersistentMachineReport(
  db: DatabaseSync,
  report: MachineReport,
  now = Date.now(),
): MachineReportResult {
  if (
    !db.isTransaction ||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_machine_registry' LIMIT 1").get() ||
    db
      .prepare("PRAGMA database_list")
      .all()
      .some((row) => !["main", "temp"].includes(String(row.name)))
  ) {
    throw new Error("Expected verified persistent machine registry transaction");
  }
  return reconcileMachineReport(db, report, { now, rejectStale: true });
}
