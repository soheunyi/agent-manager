// What the workstream overview shows, worked out from the snapshot. Pure, so it is unit-tested.

import { isNativeSubagent, workstreamWorkers } from "../../../shared/following.ts";
import type { PlaceIndex } from "../../../shared/places.ts";
import { resolveAgentDot } from "../../../shared/statusDot.ts";
import type {
  IdeaLinkView,
  AgentView,
  AttentionTriageSnapshot,
  FindingView,
  IdeaView,
  MessageView,
  PeerHeldSummaryView,
  WorkstreamView,
} from "../../../shared/types.ts";

/** The only state marks on the page. Amber is kept for "need". "unsure" is a chat whose state cannot be known,
 *  "seen" one that rests, "wait" one that a timer will wake, and "done" an Idea that the user finished. */
export type Glyph = "need" | "work" | "reply" | "wait" | "unsure" | "seen" | "done";

export interface World {
  agents: AgentView[];
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  places: PlaceIndex;
  triage?: AttentionTriageSnapshot;
  held: PeerHeldSummaryView[];
  /** Links between agents. Those an agent proposed wait for the user. */
  links?: readonly IdeaLinkView[];
  now: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** "38 min", "2 h 10 min", "3 days". */
export function duration(ms: number): string {
  const min = Math.max(0, Math.floor(ms / MIN));
  if (min < 1) return "under 1 min";
  if (min < 60) return `${min} min`;
  if (ms < DAY) return min % 60 === 0 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 60)} h ${min % 60} min`;
  const days = Math.floor(ms / DAY);
  return `${days} day${days === 1 ? "" : "s"}`;
}

/** How long ago, without minutes once it is hours: nobody plans by "1 h 59 min ago". */
export const since = (ms: number): string =>
  ms < MIN ? "just now" : `${ms < HOUR || ms >= DAY ? duration(ms) : `${Math.round(ms / HOUR)} h`} ago`;

/** The time today, with the day in front when it was earlier. */
export function clock(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (at >= midnight) return time;
  const days = Math.round((midnight - new Date(at).setHours(0, 0, 0, 0)) / DAY);
  if (days === 1) return `Yesterday, ${time}`;
  if (days < 7) return `${new Date(at).toLocaleDateString("en-GB", { weekday: "long" })}, ${time}`;
  return new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long" });
}

const KIND_NAME: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity", "agy-cli": "Antigravity" };
export const kindName = (a: Pick<AgentView, "kind">): string => KIND_NAME[a.kind.toLowerCase()] ?? a.kind;

/** An app that is closed or crashes leaves its turn open for good. After this long without a sign, nobody can tell. */
const QUIET = 10 * MIN;
/** A helper writes all the time while it works. */
const HELPER_QUIET = 2 * MIN;

/** The turn that a Claude or Codex chat has open, if its records are read and it is not a day old. */
function openTurn(a: AgentView, world: World) {
  const turn = a.stopped || a.source === "herdr" ? undefined : world.triage?.byAgentKey[a.key]?.turn;
  return turn && turn.state !== "closed" && world.now - turn.at < DAY ? turn : undefined;
}

/** Whether a chat waits for an answer, and not for permission. */
export const asksUser = (a: AgentView, world: World): boolean => openTurn(a, world)?.state === "asking";

/** A helper that still writes after the chat's own last record keeps the chat at work. */
function helperWorks(a: AgentView, world: World): boolean {
  const last = world.triage?.byAgentKey[a.key]?.turn?.at;
  return last !== undefined && world.agents.some((h) =>
    h.parentKey === a.key && (h.source === "claude-subagent" || h.parentSource === "codex-spawn") && !h.stopped && h.status !== "done" &&
    h.lastActivityAt !== null && h.lastActivityAt > last + MIN && world.now - h.lastActivityAt < HELPER_QUIET);
}

export function agentGlyph(a: AgentView, world: World): Glyph {
  // Antigravity keeps the state of a run, but not whether the user has read the reply.
  if (a.source === "agy-app" && !a.stopped) {
    if (a.status === "blocked") return "need";
    if (a.status === "working") return a.lastActivityAt !== null && world.now - a.lastActivityAt < QUIET ? "work" : "unsure";
    return a.status === "unknown" ? "unsure" : a.app?.waitsForTimer ? "wait" : "seen";
  }
  const { status } = resolveAgentDot(a, world.triage, world.workstreams, world.now);
  const turn = openTurn(a, world);
  if (status !== "blocked" && !a.stopped) {
    if (turn?.state === "asking") return "need";
    if ((turn && world.now - turn.at < QUIET) || helperWorks(a, world)) return "work";
    if (turn) return "unsure";
  }
  return status === "blocked" ? "need" : status === "working" ? "work" : status === "done" ? "reply" : status === "unknown" ? "unsure" : "seen";
}

/** Everyone at work in a workstream, without the helpers an app starts for itself. */
function crew(ws: WorkstreamView, world: World): AgentView[] {
  const own = world.places.members(ws.id).filter((a) => world.places.of(a).kind !== "subagent");
  return [...new Set([...own, ...workstreamWorkers(ws.id, world.agents, world.places)])].filter((a) => !a.stopped);
}

/** The idea an agent works on, if it still exists. */
function ideaOf(a: AgentView, world: World): IdeaView | null {
  return (a.ideaId && world.ideas.find((i) => i.id === a.ideaId)) || null;
}

export type Need =
  | { kind: "agent"; id: string; at: number | null; agent: AgentView; idea: IdeaView | null; asks?: boolean; /** The project of a worker, where the page shows another one. */ project?: string }
  | { kind: "idea"; id: string; at: number | null; idea: IdeaView }
  | { kind: "held"; id: string; at: number; held: PeerHeldSummaryView }
  | { kind: "link"; id: string; at: number | null; link: IdeaLinkView; names: [string, string] };

/** Stopped agents come first, because work waits on them. Then the newest decision. */
export function needsOf(ws: WorkstreamView, world: World): Need[] {
  const agents = crew(ws, world)
    .filter((a) => agentGlyph(a, world) === "need")
    .map((agent): Need => ({ kind: "agent", id: `agent:${agent.key}`, at: agent.lastActivityAt, agent, idea: ideaOf(agent, world), ...(asksUser(agent, world) ? { asks: true } : {}) }));
  return [...agents, ...decisions(ws.id, world.ideas, world.held, world.links)];
}

export function decisions(wsId: string, ideas: readonly IdeaView[], held: readonly PeerHeldSummaryView[], links: readonly IdeaLinkView[] = []): Need[] {
  const nameOf = (id: string) => ideas.find((i) => i.id === id)?.name ?? "An agent";
  const rows: Need[] = [
    ...ideas
      .filter((i) => i.workstreamId === wsId && i.pending)
      .map((idea): Need => ({ kind: "idea", id: `idea:${idea.id}`, at: idea.proposedAt, idea })),
    ...held.filter((h) => h.workstreamId === wsId).map((h): Need => ({ kind: "held", id: `held:${h.id}`, at: h.createdAt, held: h })),
    ...links.filter((l) => l.workstreamId === wsId && l.status === "proposed")
      .map((link): Need => ({ kind: "link", id: `link:${link.id}`, at: link.proposedAt, link, names: [nameOf(link.ideaAId), nameOf(link.ideaBId)] })),
  ];
  return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/** Stopped workers that belong to no workstream. They would otherwise be seen nowhere on this page. */
export function strayNeeds(world: World): Need[] {
  const placed = new Set(world.workstreams.flatMap((ws) => crew(ws, world).map((a) => a.key)));
  return world.agents
    .filter((a) => a.dispatch && a.herdr && !a.stopped && a.status === "blocked" && !placed.has(a.key))
    .map((agent) => ({ kind: "agent", id: `agent:${agent.key}`, at: agent.lastActivityAt, agent, idea: null }));
}

/** Stopped workers of this computer. With a mounted hub the pages show the projects there, and these would be seen nowhere. */
export function localNeeds(world: World): Need[] {
  return world.agents.flatMap((agent): Need[] => {
    if (!agent.herdr || agent.stopped || agent.status !== "blocked") return [];
    const place = world.places.of(agent);
    if (place.kind !== "worker" && !agent.dispatch) return [];
    return [{ kind: "agent", id: `agent:${agent.key}`, at: agent.lastActivityAt, agent, idea: ideaOf(agent, world), ...("ws" in place && place.ws ? { project: place.ws.name } : {}) }];
  });
}

export interface ActiveRow {
  agent: AgentView;
  idea: IdeaView | null;
  glyph: Glyph;
  task: string;
  state: string;
}

const ROW_ORDER: Record<Glyph, number> = { need: 0, work: 1, reply: 2, wait: 3, unsure: 4, seen: 5, done: 6 };

/** Agents stopped or working now, then the Idea chats used today. Main has its own button. */
export function activeRows(ws: WorkstreamView, world: World): ActiveRow[] {
  const { now } = world;
  return crew(ws, world)
    .map((agent) => ({ agent, glyph: agentGlyph(agent, world), kind: world.places.of(agent).kind }))
    .filter(({ agent, glyph, kind }) =>
      kind === "main" || kind === "coordinator"
        ? kind === "main" && glyph === "need"
        : glyph === "need" || glyph === "work" ||
          (kind === "idea" && agent.lastActivityAt !== null && now - agent.lastActivityAt < DAY))
    .map(({ agent, glyph }) => ({ agent, glyph, idea: ideaOf(agent, world), task: agent.task?.text ?? agent.title, state: stateText(agent, glyph, now) }))
    .sort((a, b) => ROW_ORDER[a.glyph] - ROW_ORDER[b.glyph] || (b.agent.lastActivityAt ?? 0) - (a.agent.lastActivityAt ?? 0));
}

/** herdr reports no activity time, so a worker's time runs from its assignment. Without a time only the state shows. */
function stateText(a: AgentView, glyph: Glyph, now: number): string {
  if (glyph === "need") return a.lastActivityAt ? `Waiting ${duration(now - a.lastActivityAt)}` : "Waiting";
  if (glyph === "work") return a.dispatch ? duration(now - a.dispatch.at) : "Working";
  if (glyph === "reply") return "New reply";
  if (glyph === "wait") return "Waiting for timer";
  return a.lastActivityAt ? `Seen ${since(now - a.lastActivityAt)}` : "";
}

/** What a chat is doing, for the line beside its name. */
export function chatState(a: AgentView, world: World): string {
  const glyph = agentGlyph(a, world);
  const what = glyph === "need" ? (asksUser(a, world) ? "waiting for your answer" : "waiting for permission")
    : glyph === "work" ? "working"
    : glyph === "reply" ? "new reply"
    : glyph === "wait" ? "waiting for timer"
    : glyph === "unsure" ? "no sign of its state"
    : a.lastActivityAt ? `seen ${since(world.now - a.lastActivityAt)}` : "";
  return what ? `${kindName(a)}, ${what}` : kindName(a);
}

/** When anyone in a workstream was last active. Null when the apps do not say. */
export function lastActive(ws: WorkstreamView, world: World): number | null {
  const times = crew(ws, world).flatMap((a) => (a.lastActivityAt === null ? [] : [a.lastActivityAt]));
  return times.length > 0 ? Math.max(...times) : null;
}

/** An Idea's mark: what needs the user wins over what is running, and that over a reply. An Idea without a chat has none
 *  while nobody works on it, so that it does not look like a chat at rest. */
export function ideaGlyph(idea: IdeaView, world: World): Glyph | null {
  if (idea.pending || world.held.some((h) => h.toIdeaId === idea.id)) return "need";
  const marks = world.agents
    .filter((a) => a.ideaId === idea.id && !a.stopped && world.places.of(a).kind !== "main")
    .map((a) => ({ glyph: agentGlyph(a, world), own: world.places.of(a).kind === "idea" }));
  if (marks.some((m) => m.glyph === "need")) return "need";
  if (marks.some((m) => m.glyph === "work")) return "work";
  const own = marks.filter((m) => m.own).map((m) => m.glyph).sort((a, b) => ROW_ORDER[a] - ROW_ORDER[b])[0];
  return own === "reply" || own === "wait" ? own : idea.status === "done" ? "done" : own ?? null;
}

/** Whether an agent's activity counts for an Idea: its connected chat, or a worker that was given a task there. Main,
 *  helpers that an app starts for itself, a chat that was connected before and agents of another project do not count. */
function worksFor(a: AgentView, idea: IdeaView, mainId: string | null, places?: PlaceIndex): boolean {
  if (a.ideaId !== idea.id || a.stopped || a.id === mainId || isNativeSubagent(a)) return false;
  if (!places) return true;
  const place = places.of(a);
  return (place.kind === "idea" || (place.kind === "worker" && Boolean(a.dispatch || a.ideaLabel))) && place.ws.id === idea.workstreamId;
}

/** The line under an Idea's name: when its chat or a worker was last active, as the apps report it. A finding or the time
 *  this app first saw an agent says nothing about that. Null when nobody is there to report. */
export function ideaLine(idea: IdeaView, agents: readonly AgentView[], mainId: string | null, now: number, places?: PlaceIndex): string | null {
  if (idea.pending === "new") {
    if (!idea.proposedBy) return "Proposed";
    const by = agents.find((a) => a.id === idea.proposedBy);
    return idea.proposedBy === mainId ? "Proposed by Main" : `Proposed by ${by?.title ?? "an agent"}`;
  }
  const times = agents.flatMap((a) => (a.lastActivityAt !== null && worksFor(a, idea, mainId, places) ? [a.lastActivityAt] : []));
  if (times.length > 0) return `Last active ${since(now - Math.max(...times))}`;
  return agents.some((a) => worksFor(a, idea, mainId, places)) ? "No activity time" : null;
}

export interface Change {
  id: string;
  /** Null for a finding on the workstream itself. */
  idea: IdeaView | null;
  text: string;
  at: number;
}

/** The latest finding of each Idea, newest first. The user's own notes are not news to them. */
export function latestFindings(ideas: readonly IdeaView[], root: FindingView | null): Change[] {
  const rows: Change[] = ideas.flatMap((idea) =>
    idea.latestFinding && idea.latestFinding.by !== "user"
      ? [{ id: idea.id, idea, text: idea.latestFinding.text, at: idea.latestFinding.at }]
      : []);
  if (root && root.by !== "user") rows.push({ id: "root", idea: null, text: root.text, at: root.at });
  return rows.sort((a, b) => b.at - a.at);
}

/** Where findings came in since the last look, in a few words, or null. Only the latest of each Idea is known here, so it
 *  counts places and not findings. */
export function newFindingsLine(findings: readonly Change[], since: number | null): string | null {
  const fresh = since === null ? [] : findings.filter((f) => f.at > since);
  const ideas = fresh.filter((f) => f.idea);
  const places = [
    ...(fresh.length > ideas.length ? ["Main"] : []),
    ...(ideas.length > 0 ? [ideas.length === 1 ? ideas[0]!.idea!.name : `${ideas.length} agents`] : []),
  ];
  return places.length > 0 ? `New findings from ${places.join(" and ")}` : null;
}

export interface Note {
  id: number;
  from: string;
  to: string;
  text: string;
  at: number;
  state: string | null;
}

/** One list from the logs of several chats. The server's own notices are left out. */
export function mergeMessages(logs: readonly { to: string; messages: MessageView[] }[], nameOf: (agentId: string) => string): Note[] {
  return logs
    .flatMap(({ to, messages }) => messages
      .filter((m) => m.fromAgentId !== null || m.via === "web")
      .map((m) => ({
        id: m.id,
        from: m.fromAgentId ? nameOf(m.fromAgentId) : "You",
        to,
        text: m.text,
        at: m.sentAt,
        state: m.outcome === "error" ? "Not confirmed" : m.outcome === "queued" && m.readAt === null ? "Not read yet" : null,
      })))
    .sort((a, b) => b.at - a.at || b.id - a.id);
}

/** Ideas in tree order with their depth. An Idea whose parent is not in the list stands at the top. */
export function ideaRows(ideas: readonly IdeaView[]): { idea: IdeaView; depth: number }[] {
  const ids = new Set(ideas.map((i) => i.id));
  const rows: { idea: IdeaView; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const idea of ideas) {
      const under = idea.parentId && ids.has(idea.parentId) ? idea.parentId : null;
      if (under !== parent || seen.has(idea.id)) continue;
      seen.add(idea.id);
      rows.push({ idea, depth });
      walk(idea.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}
