// Desktop-only graph edits. The mounted database is already open and
// bound to the profile. Never resolve a graph agent against a local pane.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";
import type { HubMapView, MapEdit } from "../shared/hubMap.ts";
import { IDEA_STATUSES } from "../shared/types.ts";
import { IdeaLinkStore } from "./ideaLinks.ts";
import { seatFor } from "./hubCoordinator.ts";
import { pausedChats } from "./hubRelayChats.ts";
import {
  RegistryError,
  MAX_FINDING,
  MAX_IDEA_NAME,
  MAX_WORKSTREAM_NAME,
  MAX_PLAN,
  MAX_RATIONALE,
  type IdeaRow,
} from "./registry.ts";

function text(raw: unknown, max: number, empty = false) {
  if (typeof raw !== "string" || raw.includes("\0") || raw.length > max || (!empty && !raw.trim()))
    throw new RegistryError(400, "Expected " + (empty ? "0" : "1") + " to " + max + " characters.");
  return raw.trim();
}
function uuid(value: unknown) {
  if (typeof value !== "string" || !uniqueId.test(value)) throw new RegistryError(400, "Invalid map identifier.");
  return value;
}
const changed = () => new RegistryError(409, "The map changed. Reload and review the current version.");
type CoordinatorEdit = {
  op: "coordinator";
  by: string;
  generation: number;
  change: { op: "propose" | "finding" | "status" | "explain"; node: string; [key: string]: unknown };
};
type Event = { ws: string; revision: string; id: string; at: number; edit: MapEdit | CoordinatorEdit };

function applyCoordinator(
  db: DatabaseSync,
  s: "main" | "source",
  ws: string,
  id: string,
  at: number,
  edit: CoordinatorEdit,
) {
  const { by, generation, change: c } = edit;
  const keys = {
    propose: ["name", "description", "why", "plan"],
    status: ["status", "why"],
    finding: ["text"],
    explain: ["why", "plan"],
  };
  if (
    !uniqueId.test(by) ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    !c ||
    typeof c.op !== "string" ||
    !Object.hasOwn(keys, c.op) ||
    Object.keys(c).some((k) => k !== "node" && k !== "op" && !keys[c.op].includes(k))
  )
    throw new RegistryError(400, "Unsupported coordinator action.");
  const node = uuid(c.node);
  const row = db.prepare(`SELECT * FROM ${s}.ideas WHERE workstream_id=? AND id=?`).get(ws, node) as
    | IdeaRow
    | undefined;
  if (!row && node !== ws) throw new RegistryError(404, "Unknown idea in this workstream.");
  const why = text(c.why === undefined ? "" : c.why, MAX_RATIONALE, true) || null;
  const plan = text(c.plan === undefined ? "" : c.plan, MAX_PLAN, true) || null;
  const author = "coordinator:hub:" + by + ":" + generation;
  if (c.op === "explain" && row && (why || plan)) {
    const field = row.pending === "done" || row.pending === "dropped" ? "pending_reason" : "rationale";
    db.prepare(`UPDATE ${s}.ideas SET ${field}=coalesce(?,${field}),plan=coalesce(?,plan),updated_at=? WHERE id=?`).run(
      why,
      plan,
      at,
      node,
    );
  } else if (row?.pending === "new") throw new RegistryError(409, "Review the proposal first.");
  else if (c.op === "propose") {
    db.prepare(
      `INSERT INTO ${s}.ideas(id,workstream_id,parent_id,name,description,pending,proposed_by,proposed_at,rationale,plan,created_at,updated_at)
   VALUES(?,?,?,?,?,'new',?,?,?,?,?,?)`,
    ).run(
      id,
      ws,
      row?.id ?? null,
      text(c.name, MAX_IDEA_NAME),
      text(c.description === undefined ? "" : c.description, 4000, true),
      author,
      at,
      why,
      plan,
      at,
      at,
    );
  } else if (c.op === "finding") {
    db.prepare(`INSERT INTO ${s}.idea_findings(idea_id,text,by,at) VALUES(?,?,?,?)`).run(
      node,
      text(c.text, MAX_FINDING),
      author,
      at,
    );
  } else if (c.op === "status" && row && !row.pending) {
    if (c.status === "open" || c.status === "active")
      db.prepare(`UPDATE ${s}.ideas SET status=?,updated_at=? WHERE id=?`).run(c.status, at, node);
    else if (c.status === "done" || c.status === "dropped")
      db.prepare(
        `UPDATE ${s}.ideas SET pending=?,proposed_by=?,pending_reason=?,proposed_at=?,updated_at=? WHERE id=?`,
      ).run(c.status, author, why, at, at, node);
    else throw new RegistryError(400, "Invalid status.");
  } else throw new RegistryError(409, "Review the current idea and its pending change.");
}

// Replay the same bounded operations in the sealed laptop transaction.
// The caller never supplies SQL, a membership, a timestamp or a new ID.
function apply(db: DatabaseSync, s: "main" | "source", { ws, id, at, edit: e }: Event) {
  if (e.op === "coordinator") {
    if (!Number.isSafeInteger(at) || at <= 0 || !db.prepare(`SELECT 1 FROM ${s}.workstreams WHERE id=?`).get(uuid(ws)))
      throw changed();
    return applyCoordinator(db, s, ws, uuid(id), at, e);
  }
  const keys: Record<MapEdit["op"], string[]> = {
    create: ["name"],
    rename: ["name"],
    add: ["name"],
    finding: ["text"],
    edit: ["name", "description", "status"],
    resolve: ["accept"],
    link: ["other", "approve"],
  };
  if (
    typeof e.op !== "string" ||
    !Object.hasOwn(keys, e.op) ||
    Object.keys(e).some((k) => k !== "op" && k !== "node" && !keys[e.op].includes(k))
  )
    throw new RegistryError(400, "Unexpected map edit fields.");
  uuid(id);
  if (ws === "new" && e.op === "create" && Number.isSafeInteger(at) && at > 0) {
    db.prepare(`INSERT INTO ${s}.workstreams(id,name,created_at) VALUES(?,?,?)`).run(
      id,
      text(e.name, MAX_WORKSTREAM_NAME),
      at,
    );
    return;
  }
  if (e.op === "create") throw new RegistryError(400, "Expected a new workstream.");
  const node = uuid(e.node);
  uuid(ws);
  if (!Number.isSafeInteger(at) || at <= 0 || !db.prepare(`SELECT 1 FROM ${s}.workstreams WHERE id=?`).get(ws))
    throw new RegistryError(404, "Unknown workstream.");
  const lookup = (target: string) => {
    const r = db.prepare(`SELECT * FROM ${s}.ideas WHERE workstream_id=? AND id=?`).get(ws, uuid(target)) as
      | IdeaRow
      | undefined;
    if (!r) throw new RegistryError(404, "Unknown idea in this workstream.");
    return r;
  };
  const row = node === ws ? null : lookup(node);
  if (e.op === "rename" && !row) {
    db.prepare(`UPDATE ${s}.workstreams SET name=? WHERE id=?`).run(text(e.name, MAX_WORKSTREAM_NAME), ws);
  } else if (e.op === "resolve" && row?.pending && typeof e.accept === "boolean") {
    if (row.pending === "new" && !e.accept) {
      // Rejection only removes an unreferenced proposal. Keep existing
      // evidence, ownership history and local assignments intact.
      const used = [
        "ideas WHERE parent_id",
        "idea_findings WHERE idea_id",
        "agent_ideas WHERE idea_id",
        "idea_links WHERE idea_a_id",
        "idea_links WHERE idea_b_id",
        "todos WHERE owner_id",
        "experiment_log_sources WHERE idea_id",
        "peer_exchanges WHERE from_idea_id",
        "peer_exchanges WHERE to_idea_id",
      ];
      if (
        used.some((ref) => db.prepare(`SELECT 1 FROM ${s}.${ref}=?`).get(node)) ||
        (s === "main" && db.prepare("SELECT 1 FROM peer_owners.owners WHERE idea=?").get(node))
      )
        throw new RegistryError(409, "This proposal still has linked records.");
      db.prepare(`DELETE FROM ${s}.ideas WHERE id=?`).run(node);
    } else
      db.prepare(`UPDATE ${s}.ideas SET status=?,pending=NULL,updated_at=? WHERE id=?`).run(
        e.accept && row.pending !== "new" ? row.pending : row.status,
        at,
        node,
      );
  } else if (row?.pending === "new") throw new RegistryError(409, "Review the proposal first.");
  else if (e.op === "add") {
    db.prepare(`INSERT INTO ${s}.ideas(id,workstream_id,parent_id,name,created_at,updated_at) VALUES(?,?,?,?,?,?)`).run(
      id,
      ws,
      row?.id ?? null,
      text(e.name, MAX_IDEA_NAME),
      at,
      at,
    );
  } else if (e.op === "edit" && row && !row.pending && IDEA_STATUSES.includes(e.status)) {
    db.prepare(`UPDATE ${s}.ideas SET name=?,description=?,status=?,updated_at=? WHERE id=?`).run(
      text(e.name, MAX_IDEA_NAME),
      text(e.description, 4000, true),
      e.status,
      at,
      node,
    );
  } else if (e.op === "finding") {
    db.prepare(`INSERT INTO ${s}.idea_findings(idea_id,text,by,at) VALUES(?,?,'user',?)`).run(
      node,
      text(e.text, MAX_FINDING),
      at,
    );
  } else if (e.op === "link" && row && typeof e.approve === "boolean") {
    const other = lookup(e.other);
    if (other.pending === "new" || other.id === node || other.parent_id === node || row.parent_id === other.id)
      throw new RegistryError(409, "Select two approved ideas outside a parent-child pair.");
    const [a, b] = [node, other.id].sort() as [string, string];
    const link = db.prepare(`SELECT * FROM ${s}.idea_links WHERE idea_a_id=? AND idea_b_id=?`).get(a, b);
    if (!link && e.approve) {
      db.prepare(
        `INSERT INTO ${s}.idea_links(id,workstream_id,idea_a_id,idea_b_id,status,approved_by,approved_at,created_at,updated_at)
     VALUES(?,?,?,?,'approved','user',?,?,?)`,
      ).run(id, ws, a, b, at, at, at);
    } else {
      if (!link || link.workstream_id !== ws || link.status === (e.approve ? "approved" : "revoked")) throw changed();
      const patch = e.approve
        ? "status='approved',approved_by='user',approved_at=?,revoked_by=NULL,revoked_at=NULL"
        : "status='revoked',revoked_by='user',revoked_at=?";
      db.prepare(`UPDATE ${s}.idea_links SET ${patch},updated_at=?,revision=revision+1 WHERE id=?`).run(
        at,
        at,
        link.id!,
      );
    }
  } else throw new RegistryError(400, "Unsupported edit for this node.");
}

const journal = (db: DatabaseSync, s: "main" | "history") =>
  !!db.prepare(`SELECT 1 FROM ${s}.sqlite_schema WHERE type='table' AND name='hub_map_edits'`).get();
export function restoreMapEdits(db: DatabaseSync) {
  if (!journal(db, "history")) return;
  const initial = db.prepare("SELECT instance FROM history.workstream_binding").get()!.instance;
  const revisions = new Map<string, string>();
  for (const entry of db.prepare("SELECT * FROM history.hub_map_edits ORDER BY seq").iterate()) {
    const ws = entry.ws === "new" ? "new" : uuid(entry.ws),
      id = uuid(entry.id);
    if (entry.revision !== (revisions.get(ws) ?? initial)) throw changed();
    apply(db, "source", {
      ws,
      id,
      revision: uuid(entry.revision),
      at: Number(entry.at),
      edit: JSON.parse(String(entry.edit)),
    });
    revisions.set(ws, id);
  }
}

function revision(db: DatabaseSync, ws: string) {
  const last =
    journal(db, "main") && db.prepare("SELECT id FROM main.hub_map_edits WHERE ws=? ORDER BY seq DESC LIMIT 1").get(ws);
  return uuid(last ? last.id : db.prepare("SELECT instance FROM main.workstream_binding").get()?.instance);
}

function snapshot(db: DatabaseSync, ws: string): HubMapView {
  const w = db
    .prepare(
      `SELECT w.id,w.name,w.main_agent_id AS mainId,w.coordinator_id AS coordinatorId,k.global_key AS coordinator
 FROM main.workstreams w LEFT JOIN main.hub_agent_keys k ON k.agent_id=w.coordinator_id WHERE w.id=?`,
    )
    .get(ws);
  if (!w) throw new RegistryError(404, "Unknown hub workstream.");
  const seat = seatFor(db, ws);
  const findings = db
    .prepare(
      `SELECT node,text,at,by FROM (SELECT idea_id AS node,text,at,by,
  row_number() OVER(PARTITION BY idea_id ORDER BY at DESC,id DESC) AS n FROM main.idea_findings
  WHERE idea_id=? OR idea_id IN (SELECT id FROM main.ideas WHERE workstream_id=?)) WHERE n<=50 ORDER BY n`,
    )
    .all(ws, ws) as unknown as HubMapView["findings"];
  const latest = new Map([...findings].reverse().map((f) => [f.node, f]));
  const ideas = db
    .prepare(
      `SELECT id,workstream_id AS workstreamId,parent_id AS parentId,name,description,status,pending,
  rationale,plan,pending_reason AS pendingReason,proposed_by AS proposedBy,proposed_at AS proposedAt
  FROM main.ideas WHERE workstream_id=? ORDER BY created_at,id`,
    )
    .all(ws);
  const routes = db
    .prepare(
      `SELECT c.idea AS node,c.machine,c.pane,EXISTS(SELECT 1 FROM (${pausedChats(db, "peer_owners")}) p
  WHERE p.machine=c.machine AND p.pane=c.pane) AS paused FROM peer_owners.active_relay_chats c
  JOIN peer_owners.owners o ON o.worktree=c.worktree AND o.idea=c.idea AND o.owner=c.machine
  WHERE c.idea=? OR c.idea IN (SELECT id FROM main.ideas WHERE workstream_id=?)`,
    )
    .all(ws, ws);
  return {
    ws: {
      id: ws,
      name: String(w.name),
      mainId: w.mainId as string | null,
      coordinatorId: seat.agent,
      threadIds: db
        .prepare("SELECT agent_id FROM main.workstream_threads WHERE workstream_id=? ORDER BY added_at,agent_id")
        .all(ws)
        .map((t) => String(t.agent_id)),
    },
    coordinator:
      seat.generation === 0
        ? (w.coordinator as string | null)
        : seat.agent
          ? "machine:hub:" + seat.provider + ":" + seat.session
          : null,
    coordinatorGeneration: seat.generation,
    revision: revision(db, ws),
    links: new IdeaLinkStore(db).listLinks({ workstreamId: ws }),
    findings,
    routes: routes as unknown as HubMapView["routes"],
    ideas: ideas.map((i) => ({
      ...i,
      hasPlan: !!i.plan,
      latestFinding: latest.get(String(i.id)) ?? null,
    })) as unknown as HubMapView["ideas"],
  };
}

export function hubCatalogRevision(db: DatabaseSync) {
  return revision(db, "new");
}

export function hubMap(
  db: DatabaseSync,
  ws: string,
  body?: Record<string, unknown>,
  verify?: () => { id: string; generation: number },
) {
  if (ws !== "new" || !body) uuid(ws);
  let resultId = ws;
  db.exec(body || verify ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const actor = verify?.();
    if (body) {
      if (
        !body.edit ||
        typeof body.edit !== "object" ||
        Array.isArray(body.edit) ||
        Object.keys(body).some((k) => k !== "revision" && k !== "edit")
      )
        throw new RegistryError(400, "Expected a revision and edit.");
      const rev = revision(db, ws);
      if (body.revision !== rev) throw changed();
      const id = randomUUID(),
        at = Date.now(),
        edit: Event["edit"] = actor
          ? {
              op: "coordinator",
              by: actor.id,
              generation: actor.generation,
              change: body.edit as CoordinatorEdit["change"],
            }
          : (body.edit as MapEdit);
      if (!actor && edit.op === "coordinator") throw new RegistryError(403, "Expected verified hub coordinator.");
      if (
        db
          .prepare(
            `SELECT 1 FROM peer_owners.owners o JOIN peer_owners.transfers t USING(worktree)
    WHERE t.state='pending' AND (o.idea=? OR o.idea IN (SELECT id FROM main.ideas WHERE workstream_id=?))`,
          )
          .get(ws, ws)
      )
        throw new RegistryError(409, "Finish or cancel the pending handoff before editing.");
      if (ws === "new") resultId = id;
      apply(db, "main", { ws, id, at, edit, revision: rev });
      db.exec(`CREATE TABLE IF NOT EXISTS main.hub_map_edits(seq INTEGER PRIMARY KEY,ws TEXT NOT NULL,
    revision TEXT NOT NULL,id TEXT NOT NULL UNIQUE,at INTEGER NOT NULL,edit TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS main.hub_map_order ON hub_map_edits(ws,seq)`);
      db.prepare("INSERT INTO main.hub_map_edits(ws,revision,id,at,edit) VALUES(?,?,?,?,?)").run(
        ws,
        rev,
        id,
        at,
        JSON.stringify(edit),
      );
    }
    const result = snapshot(db, resultId);
    db.exec("COMMIT");
    return result;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
