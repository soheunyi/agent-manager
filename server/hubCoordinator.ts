// Only the stopped profile operator changes the seat. The original laptop
// binding remains recovery data, never a fallback when a report goes stale.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { paneName, uniqueId, type HubAgent } from "../shared/hubProtocol.ts";
import { currentDirectoryAgent } from "./machineDirectory.ts";
import { heldDispatchStates } from "./dispatch/remoteAuthority.ts";
import { RegistryError } from "./registry.ts";
import { herdrAgentToView, herdrProduct } from "./snapshot.ts";
import type { HerdrAgent } from "./herdr.ts";
import { codexPaneSession } from "./codexThreads.ts";

type Seat = {
  ws: string;
  generation: number;
  agent: string | null;
  pane: string | null;
  session: string | null;
  provider: string | null;
  assigned: number;
};
type Schema = "main" | "paired";
const installed = (db: DatabaseSync, s: Schema) =>
  !!db.prepare("SELECT 1 FROM " + s + ".sqlite_schema WHERE type='table' AND name='hub_coordinators'").get();
function requireSeat(ok: unknown): asserts ok {
  if (!ok) throw new RegistryError(409, "Unverified or changed coordinator assignment");
}

function digest(db: DatabaseSync, s: Schema) {
  const rows = db.prepare(`SELECT * FROM ${s}.hub_coordinators ORDER BY ws`).all();
  requireSeat(rows.length);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

// A portable graph cannot restore or grant permission on its own.
export function verifySeats(profile: DatabaseSync, graph: DatabaseSync, s: Schema = "main") {
  const pinned = profile.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='hub_seat_pin'").get();
  if (!pinned && !installed(graph, s)) return;
  requireSeat(pinned && installed(graph, s));
  const pins = profile.prepare("SELECT digest FROM main.hub_seat_pin").all();
  requireSeat(pins.length === 1 && pins[0]!.digest === digest(graph, s));
}

export function seatFor(db: DatabaseSync, ws: string, s: Schema = "main"): Seat {
  const source = db.prepare(`SELECT coordinator_id FROM ${s}.workstreams WHERE id=?`).get(ws);
  requireSeat(source && uniqueId.test(ws));
  if (installed(db, s)) {
    const active = db.prepare(`SELECT * FROM ${s}.hub_coordinators WHERE ws=?`).get(ws);
    if (active) return active as Seat;
  }
  return {
    ws,
    generation: 0,
    agent: source.coordinator_id as string | null,
    pane: null,
    session: null,
    provider: null,
    assigned: 0,
  };
}

export function assertCoordinatorStopped(db: DatabaseSync) {
  if (installed(db, "paired") && db.prepare("SELECT 1 FROM paired.hub_coordinators WHERE agent IS NOT NULL").get())
    throw new Error("Release every mounted coordinator before retirement");
}

function verifyOccupant(agents: HerdrAgent[], pane: string, session: string) {
  const matches = agents.filter((a) => a.pane_id === pane || a.agent_session?.value === session);
  const live = matches[0];
  requireSeat(
    paneName.test(pane) &&
      matches.length === 1 &&
      live?.agent &&
      live.pane_id === pane &&
      live.agent_session?.value === session &&
      !live.launch_pending &&
      live.agent_status !== "unknown",
  );
  if (live.agent === "codex") {
    const match = codexPaneSession(herdrAgentToView(live), agents.map(herdrAgentToView));
    requireSeat(match.status === "matched" && match.sessionId === session);
  }
  return live;
}

function confirmedAgent(db: DatabaseSync, pane: string, session: string, live: HerdrAgent, pin: string | undefined) {
  const row = db
    .prepare(
      `SELECT d.received,m.enrollment,d.agents FROM peer_devices.devices d
 JOIN peer_devices.directory_machines m USING(machine) WHERE machine='hub'`,
    )
    .get();
  const id = currentDirectoryAgent(db, "hub", pane, "peer_devices");
  requireSeat(id && uniqueId.test(id) && pin && row?.enrollment === pin && typeof row.received === "number");
  const report: HubAgent | undefined = JSON.parse(String(row.agents)).find((a: HubAgent) => a.pane === pane);
  requireSeat(report && report.session === session && report.provider === live.agent && herdrProduct(report.provider));
  return { id, received: row.received, report };
}

// A delayed report may reveal that a predecessor came back. It cannot
// reclaim the seat, and the replacement must pause until it is reconciled.
function noLaptopConflict(db: DatabaseSync, ws: string, s: Schema) {
  const original = db
    .prepare(
      `SELECT w.coordinator_id,a.agent_session,a.external_id,a.pane_id,k.agent_id
 FROM ${s}.workstreams w LEFT JOIN ${s}.agents a ON a.id=w.coordinator_id
 LEFT JOIN peer_devices.directory_coordinators k ON k.workstream_id=w.id WHERE w.id=?`,
    )
    .get(ws);
  requireSeat(original && original.coordinator_id === original.agent_id);
  if (!original.coordinator_id) return;
  const d = db.prepare("SELECT agents FROM peer_devices.devices WHERE machine='laptop'").get();
  requireSeat(d);
  requireSeat(
    !JSON.parse(String(d.agents)).some(
      (a: HubAgent) =>
        a.status !== "stopped" &&
        (a.pane === original.pane_id || a.session === original.agent_session || a.session === original.external_id),
    ),
  );
}

function quiet(db: DatabaseSync, ws: string) {
  const table = (name: string) =>
    db.prepare("SELECT 1 FROM peer_owners.sqlite_schema WHERE type='table' AND name=?").get(name);
  if (
    (table("dispatch_operations") &&
      db
        .prepare("SELECT 1 FROM peer_owners.dispatch_operations WHERE workstream=? AND state IN " + heldDispatchStates)
        .get(ws)) ||
    (table("dispatch_local_slots") &&
      db.prepare("SELECT 1 FROM peer_owners.dispatch_local_slots WHERE workstream=? AND released=0").get(ws)) ||
    db.prepare("SELECT 1 FROM paired.dispatch_workers WHERE workstream_id=? AND closed_at IS NULL").get(ws) ||
    db
      .prepare(
        `SELECT 1 FROM peer_owners.transfers t JOIN peer_owners.owners o USING(worktree)
 WHERE t.state='pending' AND (o.idea=? OR o.idea IN (SELECT id FROM paired.ideas WHERE workstream_id=?))`,
      )
      .get(ws, ws)
  )
    throw new Error("Reconcile workers and handoffs before changing coordinator");
}

export type Selection =
  | { op: "status"; ws: string }
  | {
      op: "bind" | "release";
      ws: string;
      instance: string;
      generation: number;
      confirmedStopped?: string;
      pane?: string;
      session?: string;
    };

// All four files reserved by the operator. Each successful transition
// consumes one generation, including release. No automatic takeover.
export function selectCoordinator(db: DatabaseSync, request: Selection, agents: HerdrAgent[], pin: string | undefined) {
  requireSeat(db.isTransaction);
  verifySeats(db, db, "paired");
  const { ws } = request;
  const before = seatFor(db, ws, "paired");
  const instance = db.prepare("SELECT instance FROM paired.workstream_binding").get()!.instance;
  if (request.op === "status") return { instance, ...before };
  requireSeat(
    request.instance === instance &&
      request.generation === before.generation &&
      Number.isSafeInteger(before.generation + 1),
  );
  quiet(db, ws);
  let agent: string | null = null,
    pane: string | null = null,
    session: string | null = null,
    provider: string | null = null;
  if (request.op === "release") {
    requireSeat(before.agent && before.agent === request.confirmedStopped);
    if (!before.generation) noLaptopConflict(db, ws, "paired");
    if (before.generation) {
      requireSeat(!agents.some((a) => a.pane_id === before.pane || a.agent_session?.value === before.session));
    }
    // A positive report, even one that has aged out, overrides an operator's mistaken stop assertion.
    const previous = db
      .prepare("SELECT machine,agent_session,pane_id FROM peer_devices.directory_agents WHERE id=?")
      .get(before.agent);
    requireSeat(previous && previous.machine === (before.generation ? "hub" : "laptop"));
    const d = db.prepare("SELECT agents FROM peer_devices.devices WHERE machine=?").get(previous.machine);
    requireSeat(d);
    requireSeat(
      !JSON.parse(String(d.agents)).some(
        (a: HubAgent) =>
          a.status !== "stopped" &&
          (a.pane === previous.pane_id || a.session === previous.agent_session || a.session === before.session),
      ),
    );
  } else {
    requireSeat(request.op === "bind" && !before.agent && request.pane && request.session);
    noLaptopConflict(db, ws, "paired");
    pane = request.pane;
    session = request.session;
    const live = verifyOccupant(agents, pane, session);
    const { id, report } = confirmedAgent(db, pane, session, live, pin);
    requireSeat(
      ["idle", "done"].includes(report.status) &&
        ["idle", "done"].includes(live.agent_status) &&
        live.interactive_ready,
    );
    requireSeat(
      !db
        .prepare(
          `SELECT 1 FROM paired.agents a WHERE a.id=? AND (a.machine!='hub' OR a.role!='unassigned'
    OR a.parent_id IS NOT NULL OR EXISTS(SELECT 1 FROM paired.agent_ideas WHERE agent_id=a.id)
    OR EXISTS(SELECT 1 FROM paired.workstream_threads WHERE agent_id=a.id)
    OR EXISTS(SELECT 1 FROM paired.dispatch_workers WHERE agent_id=a.id AND closed_at IS NULL))`,
        )
        .get(id),
    );
    agent = id;
    provider = report.provider;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS paired.hub_coordinators(ws TEXT PRIMARY KEY REFERENCES workstreams(id),
  generation INTEGER NOT NULL,agent TEXT UNIQUE,pane TEXT UNIQUE,session TEXT UNIQUE,provider TEXT,assigned INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS main.hub_seat_pin(digest TEXT NOT NULL) STRICT`);
  db.prepare(
    `INSERT INTO paired.hub_coordinators VALUES(?,?,?,?,?,?,?) ON CONFLICT(ws) DO UPDATE SET
  generation=excluded.generation,agent=excluded.agent,pane=excluded.pane,session=excluded.session,provider=excluded.provider,assigned=excluded.assigned`,
  ).run(ws, before.generation + 1, agent, pane, session, provider, Date.now());
  db.exec("DELETE FROM main.hub_seat_pin");
  db.prepare("INSERT INTO main.hub_seat_pin VALUES(?)").run(digest(db, "paired"));
  return { instance, ...seatFor(db, ws, "paired") };
}

// Check the service-held writer, current report, live Herdr process and
// reconciled local identity together immediately before a coordinator action.
export function coordinatorActor(
  profile: DatabaseSync,
  db: DatabaseSync,
  local: DatabaseSync,
  ws: string,
  body: Record<string, unknown>,
  agents: HerdrAgent[],
  pin: string | undefined,
) {
  requireSeat(profile.isTransaction && db.isTransaction);
  verifySeats(profile, db);
  const seat = seatFor(db, ws);
  noLaptopConflict(db, ws, "main");
  requireSeat(
    seat.agent &&
      seat.pane &&
      seat.session &&
      seat.generation > 0 &&
      seat.generation === body.generation &&
      seat.agent === body.agent &&
      seat.pane === body.actor &&
      seat.session === body.session &&
      db.prepare("SELECT instance FROM main.workstream_binding").get()?.instance === body.instance,
  );
  const live = verifyOccupant(agents, seat.pane, seat.session);
  const { id, received, report } = confirmedAgent(db, seat.pane, seat.session, live, pin);
  requireSeat(id === seat.agent && report.provider === seat.provider && received > seat.assigned);
  const rows = local
    .prepare(
      `SELECT a.* FROM agents a WHERE a.source='herdr' AND a.ended_at IS NULL AND
  (a.pane_id=? OR a.agent_session=?)`,
    )
    .all(seat.pane, seat.session);
  const current = rows[0];
  requireSeat(
    rows.length === 1 &&
      current &&
      current.agent_session === seat.session &&
      current.pane_id === seat.pane &&
      current.kind === seat.provider &&
      current.session_unknown === 0 &&
      current.parent_id === null &&
      current.role === "unassigned" &&
      !local.prepare("SELECT 1 FROM dispatch_workers WHERE agent_id=? AND closed_at IS NULL").get(current.id!),
  );
  return { id, generation: seat.generation, observedAt: received };
}
