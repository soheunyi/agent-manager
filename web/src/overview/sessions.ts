// What All sessions and the Timeline show, worked out from the snapshot. Pure, so it is unit-tested.

import { allSessionsGroups, isNativeSubagent, matchesQuery } from "../../../shared/following.ts";
import { splitMachineKey } from "../../../shared/machineIdentity.ts";
import { BUSY, busyMs, segments, type Segment, type TimelineResponse } from "../../../shared/timeline.ts";
import { resolveAgentDot } from "../../../shared/statusDot.ts";
import type { AgentView, AttentionTriageSnapshot, FindingView, IdeaView, MarkReadItem, ProviderUsage, Snapshot, UsageWindow, WorkstreamView } from "../../../shared/types.ts";
import { agentGlyph, clock, duration, ideaGlyph, kindName, since, type Glyph, type World } from "./model.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export type SessionState = "need" | "work" | "reply" | "seen" | "quiet";
export const STATES: { id: SessionState; label: string }[] = [
  { id: "need", label: "Needs you" },
  { id: "work", label: "Working" },
  { id: "reply", label: "New reply" },
  { id: "seen", label: "Seen recently" },
  { id: "quiet", label: "Quiet" },
];
export const glyphOf = (state: SessionState): Glyph | null => (state === "quiet" ? null : state);

export interface SessionRow {
  key: string;
  state: SessionState;
  glyph: Glyph | null;
  title: string;
  /** "Main", the Idea's name, or nothing for a chat in no workstream. */
  place: string;
  ideaId: string | null;
  kind: string;
  host: string;
  active: string;
  /** Null for an agent on another host, which can only be looked at. */
  agent: AgentView | null;
  /** Left out until older sessions are asked for. */
  older: boolean;
  /** An app started it for itself, such as a subagent. Left out until these are asked for. */
  helper: boolean;
  /** The session of its transcript. Null where none can be read. */
  record: string | null;
  /** What marking it as read covers, as shown in this row, while its last reply is unread. Also set while the row says something else first. */
  unread: MarkReadItem | null;
}

export interface SessionGroup {
  ws: WorkstreamView | null;
  /** Set for the agents that a remote host reports outside of any workstream here. */
  host: string | null;
  rows: SessionRow[];
}

const ORDER: Record<SessionState, number> = { need: 0, work: 1, reply: 2, seen: 3, quiet: 4 };

function hostOf(a: AgentView, local: string): string {
  if (!a.key.startsWith("machine:")) return local;
  try {
    return splitMachineKey(a.key).machine;
  } catch {
    return "Unknown machine";
  }
}

export const isHelper = (a: AgentView): boolean => !a.dispatch && (isNativeSubagent(a) || a.parentSource === "agy-parent");

/** Every word must be somewhere in what the row shows, or in what the app knows about the chat. */
export function matchesRow(row: SessionRow, query: string): boolean {
  const shown = [row.title, row.place, row.kind, row.host, row.agent ? "" : row.record].join(" ").toLowerCase();
  return query.trim().split(/\s+/).filter(Boolean).every((word) => shown.includes(word.toLowerCase()) || (row.agent !== null && matchesQuery(row.agent, word)));
}

/** What marking a transcript as read covers, up to the reply that the page shows. */
export const readUpTo = (sessionId: string, seq: number, uid: string | null | undefined, now: number): MarkReadItem => ({
  sessionId,
  displayedHighWaterSeq: seq,
  ...(uid ? { displayedHighWaterUid: uid } : {}),
  markSeenNew: true,
  ...(!uid && !seq ? { seenAt: now } : {}),
});

/** The session of the transcript that belongs to a chat now, or null. */
export function recordOf(agent: AgentView, triage: AttentionTriageSnapshot | undefined): string | null {
  const id = triage?.byAgentKey[agent.key]?.sessionId;
  return id !== undefined && triage!.bySessionId[id]?.agentKey === agent.key ? id : null;
}

/** Chats that wait for the user are listed whatever their age, and an unread reply also while the chat does something else. */
export const waits = (state: SessionState | null): boolean => state === "need" || state === "reply";
export const inState = (row: SessionRow, state: SessionState): boolean => row.state === state || (state === "reply" && row.unread !== null);

/** `helpers` lists what apps started for themselves too. */
export function sessionGroups(snapshot: Snapshot, world: World, helpers = false): SessionGroup[] {
  const { now, places } = world;
  const local = snapshot.localMachine?.trim() || "This computer";
  const options = { agents: world.agents, workstreams: world.workstreams, ideas: world.ideas, query: "", showHelpers: true, now };
  const current = new Set(allSessionsGroups({ ...options, showRecent: false }).groups.flatMap((g) => g.agents.map((a) => a.key)));
  // One that the user connected to a project is a chat of theirs, whoever started it.
  const helps = (a: AgentView): boolean => isHelper(a) && !["main", "idea"].includes(places.of(a).kind);
  const rowOf = (agent: AgentView): SessionRow => {
    const record = recordOf(agent, world.triage), said = record === null ? null : world.triage!.bySessionId[record]!;
    const glyph = agentGlyph(agent, world);
    const at = agent.lastActivityAt;
    const state: SessionState = agent.stopped ? "quiet" : glyph === "wait" ? "seen" : glyph === "need" || glyph === "work" || glyph === "reply" ? glyph : agent.herdr || (at !== null && now - at < DAY) ? "seen" : "quiet";
    const place = places.of(agent);
    return {
      key: agent.key,
      state,
      glyph: state !== "quiet" && (glyph === "unsure" || glyph === "wait") ? glyph : glyphOf(state),
      title: place.kind === "main" ? "Main" : agent.dispatch?.task ?? agent.task?.text ?? agent.title,
      place: place.kind === "main" ? "Whole project" : ("idea" in place && place.idea) || "",
      ideaId: place.kind === "main" ? null : world.ideas.find((i) => i.id === agent.ideaId)?.id ?? null,
      kind: kindName(agent),
      host: hostOf(agent, local),
      active: agent.stopped ? `Ended ${since(now - agent.stopped.stoppedAt)}`
        : state === "work" ? "Now"
        : state === "need" ? (at ? `Waiting ${duration(now - at)}` : "Waiting")
        : at ? since(now - at) : "",
      agent,
      older: !current.has(agent.key) || agent.stopped !== undefined,
      helper: helps(agent),
      record,
      unread: said && resolveAgentDot(agent, world.triage, world.workstreams, now).status === "done" ? readUpTo(said.sessionId, said.latestAssistantSeq, said.latestAssistantUid, now) : null,
    };
  };
  const groups: SessionGroup[] = allSessionsGroups({ ...options, showRecent: true }).groups.map(({ ws, agents }) => ({
    ws,
    host: null,
    // Helpers that an app starts for itself are not sessions of the user's.
    rows: agents.filter((a) => helpers || !helps(a)).map(rowOf),
  }));
  const remote = new Map<string, SessionRow[]>();
  for (const a of snapshot.remoteInventory?.agents ?? []) {
    const state: SessionState = a.stale ? "quiet" : a.status === "blocked" ? "need" : a.status === "working" ? "work" : "seen";
    remote.set(a.machineLabel, [...(remote.get(a.machineLabel) ?? []), {
      key: a.qualifiedId, state, glyph: glyphOf(state), title: a.title, place: "", ideaId: null, kind: kindName(a), host: a.machineLabel,
      active: a.stale ? `Read ${since(now - a.lastSeenAt)}` : state === "work" ? "Now" : state === "need" ? "Waiting" : since(now - a.lastSeenAt),
      agent: null, older: false, helper: false, record: null, unread: null,
    }]);
  }
  for (const [host, rows] of remote) groups.push({ ws: null, host, rows });
  return groups
    .map((g) => ({ ...g, rows: [...g.rows].sort((a, b) => ORDER[a.state] - ORDER[b.state]) }))
    .filter((g) => g.rows.length > 0);
}

/** The end of each ID, as much of it as tells it from the others. IDs made about the same time begin alike. */
export function shortIds(ids: readonly string[]): Map<string, string> {
  const short = new Map<string, string>();
  let left = [...new Set(ids)];
  for (let n = 8; left.length > 0; n += 4) {
    const uses = new Map<string, number>();
    for (const id of left) uses.set(id.slice(-n), (uses.get(id.slice(-n)) ?? 0) + 1);
    for (const id of left) if (uses.get(id.slice(-n)) === 1 || id.length <= n) short.set(id, id.slice(-n));
    left = left.filter((id) => !short.has(id));
  }
  return short;
}

/** Transcripts that belong to no chat in `listed`: nothing is left of the chat but what was said. They are only to be read. */
export function recordRows(snapshot: Snapshot, world: World, listed: readonly SessionRow[]): SessionRow[] {
  const taken = new Set(listed.map((r) => r.record));
  const left = Object.values(world.triage?.bySessionId ?? {}).filter((s) => !taken.has(s.sessionId));
  const names = shortIds(left.map((s) => s.sessionId.replace(/^[^:]*:/, "")));
  return left
    .sort((a, b) => Number(b.turnInProgress ?? false) - Number(a.turnInProgress ?? false) || (b.freshnessAt ?? 0) - (a.freshnessAt ?? 0))
    .map((s): SessionRow => {
      const [provider = "", id = ""] = s.sessionId.split(/:(.*)/s), kind = kindName({ kind: provider });
      const state: SessionState = s.turnInProgress ? "work" : s.freshnessAt !== null && world.now - s.freshnessAt < DAY ? "seen" : "quiet";
      return {
        key: s.sessionId, state, glyph: glyphOf(state), title: `${kind} chat ${names.get(id)}`, place: "", ideaId: null, kind,
        host: snapshot.localMachine?.trim() || "This computer", active: state === "work" ? "Now" : s.freshnessAt !== null ? since(world.now - s.freshnessAt) : "",
        agent: null, older: false, helper: false, record: s.sessionId, unread: null,
      };
    });
}

export interface UsageBar {
  name: string;
  used: number;
  /** How much of the window has passed, from 0 to 100. Null when the provider does not say. */
  passed: number | null;
  resets: string;
}

const isWeek = (w: UsageWindow) => (w.windowMinutes ?? 0) >= 6 * 24 * 60 || /week|seven/.test(w.name);
function windowTitle(w: UsageWindow): string {
  if (isWeek(w)) return "Week";
  if (w.windowMinutes) return w.windowMinutes % 60 === 0 ? `${w.windowMinutes / 60} hours` : `${w.windowMinutes} min`;
  return /five/.test(w.name) ? "5 hours" : w.name;
}

/** "13:40" today, "Tue 22:00" later on. */
export function dayTime(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return new Date(at).toDateString() === new Date(now).toDateString() ? time : `${new Date(at).toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}

/** Too little of a window has passed to say how fast it is used. */
const EARLY = 5;

export function usageOf(u: ProviderUsage, now: number): { bars: UsageBar[]; line: string } {
  const windows = u.windows
    // Antigravity also reports other models. As elsewhere in the app, only the Gemini windows count.
    .filter((w) => !w.name.startsWith("other:") && (w.resetsAt === null || w.resetsAt > now))
    .sort((a, b) => Number(isWeek(a)) - Number(isWeek(b)));
  let line = "";
  const bars = windows.map((w): UsageBar => {
    const used = Math.min(100, Math.max(0, w.usedPercent));
    const length = w.windowMinutes ? w.windowMinutes * MIN : null;
    const elapsed = length && w.resetsAt !== null ? Math.min(length, Math.max(0, length - (w.resetsAt - now))) : null;
    const passed = elapsed === null ? null : (elapsed / length!) * 100;
    const name = windowTitle(w);
    if (passed !== null && passed >= EARLY && used > passed && used < 100) {
      line = `At this pace the ${isWeek(w) ? "week" : name} run${isWeek(w) ? "s" : ""} out ${dayTime(now + ((100 - used) * elapsed!) / used, now).replace(/^(?=\d)/, "at ")}.`;
    }
    if (used >= 100) line = `Used up until ${w.resetsAt ? dayTime(w.resetsAt, now) : "it resets"}.`;
    return { name, used, passed, resets: w.resetsAt === null ? "" : `resets ${dayTime(w.resetsAt, now)}` };
  });
  if (u.stale && u.updatedAt !== null) line = `Read ${since(now - u.updatedAt)}, so this can be out of date.`;
  else if (bars.length === 0) line = u.note ?? "No usage has been reported.";
  else if (!line && bars.every((b) => b.passed !== null)) line = "Inside its limits at this pace.";
  return { bars, line };
}

/* Timeline */

export interface Track {
  key: string;
  name: string;
  glyph: Glyph | null;
  kinds: string;
  /** Null for Main. */
  ideaId: string | null;
  bars: Segment[];
  findings: { at: number; text: string }[];
  worked: number;
}

export interface TrackGroup {
  ws: WorkstreamView | null;
  tracks: Track[];
}

/** Several agents can work on one Idea at once: a bar covers all of them, and waiting for the user wins. */
export function joinBars(lists: readonly Segment[][]): Segment[] {
  const all = lists.flat().filter((s) => BUSY.has(s.status));
  const cuts = [...new Set(all.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const from = cuts[i]!;
    const to = cuts[i + 1]!;
    const here = new Set(all.filter((s) => s.from <= from && s.to >= to).map((s) => s.status));
    const status = here.has("blocked") ? "blocked" : here.has("working") ? "working" : here.has("active") ? "active" : null;
    if (!status) continue;
    const last = out[out.length - 1];
    if (last && last.status === status && last.to === from) last.to = to;
    else out.push({ status, from, to });
  }
  return out;
}

export function timelineGroups(data: TimelineResponse, world: World, rootFindings: Record<string, FindingView>, onlyWs: string | null): TrackGroup[] {
  const { places } = world;
  const within = (f: FindingView | null | undefined) => (f && f.at >= data.since && f.at <= data.until ? [{ at: f.at, text: f.text }] : []);
  const track = (key: string, name: string, glyph: Glyph | null, ideaId: string | null, agents: AgentView[], findings: Track["findings"]): Track | null => {
    const drawn = agents
      .map((a) => ({ a, bars: segments(data.events[a.id] ?? [], data.since, data.until).filter((s) => BUSY.has(s.status)) }))
      .filter((d) => d.bars.length > 0);
    if (drawn.length === 0 && findings.length === 0) return null;
    const bars = joinBars(drawn.map((d) => d.bars));
    return {
      key, name, glyph, ideaId, bars, findings,
      kinds: [...new Set((drawn.length > 0 ? drawn.map((d) => d.a) : agents).map(kindName))].join(", "),
      worked: busyMs(bars.filter((s) => s.status === "working")),
    };
  };
  const present = (rows: (Track | null)[]) => rows.filter((r): r is Track => r !== null);
  const groups: TrackGroup[] = world.workstreams
    .filter((ws) => onlyWs === null || ws.id === onlyWs)
    .map((ws) => {
      const members = places.members(ws.id);
      const ideas = world.ideas.filter((i) => i.workstreamId === ws.id);
      const placed = (i: IdeaView) => members.filter((a) => a.ideaId === i.id && a.id !== ws.mainId);
      const own = members.filter((a) => a.id === ws.mainId);
      const taken = new Set([...own, ...ideas.flatMap(placed)]);
      const rest = members.filter((a) => !taken.has(a) && places.of(a).kind !== "subagent");
      return {
        ws,
        tracks: present([
          track(ws.id, "Main", own[0] ? agentGlyph(own[0], world) : null, null, own, within(rootFindings[ws.id])),
          ...ideas.map((i) => track(i.id, i.name, ideaGlyph(i, world), i.id, placed(i), within(i.latestFinding))),
          ...rest.map((a) => track(a.key, a.task?.text ?? a.title, agentGlyph(a, world), null, [a], [])),
        ]),
      };
    });
  if (onlyWs === null) {
    groups.push({
      ws: null,
      tracks: present(world.agents.filter((a) => places.of(a).kind === "unlinked").map((a) => track(a.key, a.title, agentGlyph(a, world), null, [a], []))),
    });
  }
  return groups.filter((g) => g.tracks.length > 0);
}

/** Where the axis has marks: whole hours or days in the reader's own time zone. */
export function ticksOf(from: number, until: number, hours: number): { at: number; label: string }[] {
  const step = hours <= 1 ? 10 : hours <= 6 ? 60 : hours <= 24 ? 180 : 1440;
  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  const out: { at: number; label: string }[] = [];
  for (; d.getTime() < until; d.setMinutes(d.getMinutes() + step)) {
    if (d.getTime() <= from) continue;
    out.push({ at: d.getTime(), label: hours > 24 ? d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric" }) : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) });
  }
  return out;
}

export const spanText = (s: Segment, now: number): string => `${clock(s.from, now)} to ${clock(s.to, now).replace(/^.*, /, "")}, ${duration(s.to - s.from)}`;
