// The hub's side of /device/chats: which chats another enrolled machine may see. It reads the committed reports and
// sends nothing to a chat. Titles come from the hub's own chat readers for one answer and are never stored here.

import type { DatabaseSync } from "node:sqlite";
import { isHubChatProvider, type HubChat, type HubChatsReply, type HubChatsRequest, type HubMachine } from "../shared/hubChats.ts";
import { machineName, parseAgent } from "../shared/hubProtocol.ts";
import type { PlaceIndex } from "../shared/places.ts";
import type { AgentView } from "../shared/types.ts";
import { relayChatPane } from "./hubRelayChats.ts";
import { enrollmentKey } from "./machineRegistry.ts";

const OFFLINE_MS = 45_000;
/** A viewer that asks no more also keeps no quiet chat in the reports. */
const WANTED_MS = 60_000;
const MAX_LINKED = 256;

/** What the hub knows about a chat on its own disk. */
export interface LocalChat {
  /** Null when only the mounted registry knows the chat. */
  title: string | null;
  lastActivityAt: number | null;
  role: HubChat["role"];
  idea: string | null;
}
export type LocalChats = () => ReadonlyMap<string, LocalChat>;

const hasShares = (db: DatabaseSync) =>
  db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='chat_viewers'").get() !== undefined;

/** Lets the enrolled `viewer` list the chats of `machine`. Removing either enrollment ends it. */
export function shareChats(db: DatabaseSync, machine: string, viewer: string) {
  if (!machineName.test(machine) || !machineName.test(viewer) || machine === viewer) throw new Error("Expected two different machines");
  db.exec(`CREATE TABLE IF NOT EXISTS chat_viewers(
    viewer TEXT NOT NULL REFERENCES devices(machine) ON DELETE CASCADE,
    machine TEXT NOT NULL REFERENCES devices(machine) ON DELETE CASCADE,
    PRIMARY KEY(viewer,machine))`);
  db.prepare("INSERT OR IGNORE INTO chat_viewers VALUES(?,?)").run(viewer, machine);
}

export function unshareChats(db: DatabaseSync, machine: string, viewer: string) {
  if (hasShares(db)) db.prepare("DELETE FROM chat_viewers WHERE viewer=? AND machine=?").run(viewer, machine);
}

/** The connected chats that each viewer asked about last. In memory: the next question brings them back. */
export class WantedChats {
  private readonly byViewer = new Map<string, { at: number; panes: Map<string, Set<string>> }>();

  set(viewer: string, linked: NonNullable<HubChatsRequest["linked"]>, now: number) {
    const panes = new Map<string, Set<string>>();
    for (const { machine, pane } of linked) panes.set(machine, (panes.get(machine) ?? new Set()).add(pane));
    this.byViewer.set(viewer, { at: now, panes });
  }

  /** Panes that a report of `machine` should include, for viewers that may still see it. */
  of(db: DatabaseSync, machine: string, now: number): Set<string> {
    const wanted = new Set<string>();
    if (!this.byViewer.size || !hasShares(db)) return wanted;
    for (const { viewer } of db.prepare("SELECT viewer FROM chat_viewers WHERE machine=?").all(machine)) {
      const asked = this.byViewer.get(String(viewer));
      if (!asked || now - asked.at >= WANTED_MS) continue;
      // The reporters look up only these two apps by ID.
      for (const pane of asked.panes.get(machine) ?? []) if (relayChatPane.test(pane)) wanted.add(pane);
    }
    return wanted;
  }
}

export function checkLinked(linked: unknown): NonNullable<HubChatsRequest["linked"]> {
  if (!Array.isArray(linked) || linked.length > MAX_LINKED || linked.some((l) => typeof l?.machine !== "string" || !machineName.test(l.machine) ||
      typeof l.pane !== "string" || !/^[a-z]+-app:[a-zA-Z0-9_-]{1,120}$/.test(l.pane))) throw new Error("Invalid connected chats");
  return linked as NonNullable<HubChatsRequest["linked"]>;
}

/**
 * `home` is the enrollment of the hub's own reporter, when the operator pinned it. Without it, only the machine that is
 * enrolled as "hub" is the hub itself. What the hub knows from its own disk goes with no other machine.
 */
export function sharedChats(db: DatabaseSync, viewer: string, local: ReadonlyMap<string, LocalChat>, now: number, home?: string): HubChatsReply {
  if (!hasShares(db)) return { viewer, machines: [] };
  const rows = db.prepare(`SELECT d.machine,d.digest,d.received,d.agents FROM chat_viewers v JOIN devices d USING(machine)
    WHERE v.viewer=? ORDER BY d.machine`).all(viewer) as { machine: string; digest: string; received: number | null; agents: string }[];
  const reports = rows.map((row) => ({ ...row, enrollment: enrollmentKey(row.digest),
    agents: (JSON.parse(row.agents) as unknown[]).map((a) => parseAgent(a as Parameters<typeof parseAgent>[0])) }));
  const handed = db.prepare("SELECT idea,pane FROM relay.active_relay_chats WHERE machine=?");
  const machines = reports.map(({ machine, enrollment, received, agents }): HubMachine => {
    const itself = home === undefined ? machine === "hub" : home === enrollment;
    const ideas = new Map(handed.all(machine).map((r) => [String(r.pane), String(r.idea)]));
    const chats = agents.flatMap(({ provider, session, pane, status }): HubChat[] => {
      if (!isHubChatProvider(provider) || pane !== `${provider}:${session}`) return [];
      const own = itself ? local.get(pane) : undefined;
      return [{ provider, session, status, title: own?.title ?? null, lastActivityAt: own?.lastActivityAt ?? null,
        role: own?.role ?? null, idea: ideas.get(pane) ?? own?.idea ?? null }];
    });
    return { machine, enrollment, received, offline: received === null || now - received >= OFFLINE_MS, chats };
  });
  return { viewer, machines };
}

/** The hub's own desktop chats. `graph` is the mounted registry of another machine, which has its own Mains and Ideas. */
export function localChats(agents: readonly AgentView[], places: PlaceIndex, graph?: DatabaseSync): Map<string, LocalChat> {
  const chats = new Map<string, LocalChat>();
  for (const a of agents) {
    if (!a.app || a.key.startsWith("machine:") || !isHubChatProvider(a.source)) continue;
    const { kind } = places.of(a);
    chats.set(`${a.source}:${a.app.id}`, {
      title: a.title, lastActivityAt: a.lastActivityAt,
      role: kind === "main" || kind === "coordinator" ? "main" : kind === "worker" || kind === "subagent" ? "worker" : null,
      idea: a.ideaId ?? null,
    });
  }
  if (!graph) return chats;
  const rows = graph.prepare(`SELECT a.source||':'||a.external_id AS pane,l.idea_id AS idea,
      EXISTS(SELECT 1 FROM main.workstreams w WHERE a.id IN (w.main_agent_id,w.coordinator_id)) AS main
    FROM main.agents a LEFT JOIN main.agent_ideas l ON l.agent_id=a.id
    WHERE a.machine='hub' AND a.ended_at IS NULL AND a.external_id IS NOT NULL`).all();
  for (const row of rows) {
    if (!row.main && typeof row.idea !== "string") continue;
    // A quiet chat can be missing from the snapshot and still be reported. Its role must not get lost.
    const chat = chats.get(String(row.pane)) ?? { title: null, lastActivityAt: null, role: null, idea: null };
    if (row.main) chat.role = "main";
    if (typeof row.idea === "string") chat.idea = row.idea;
    chats.set(String(row.pane), chat);
  }
  return chats;
}
