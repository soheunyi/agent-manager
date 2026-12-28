// Which chats an Idea can take, the note that starts a new one, and how a chat changes its place.

import type { AgentView, IdeaView, WorkstreamView } from "../../../shared/types.ts";
import { addWorkstreamThread, patchAgent, removeWorkstreamThread } from "../api.ts";
import { eligibleThreadCandidates } from "../threadCandidates.ts";
import { kindName, since, type World } from "./model.ts";

/** Where a chat belongs. No Idea means the workstream's own list of chats. */
export interface Seat {
  wsId: string;
  ideaId: string | null;
}

export interface ChatOption {
  agent: AgentView;
  /** App and last activity, then where it is now. */
  note: string;
  /** Null when it is free. */
  seat: Seat | null;
}

export const seatOf = (a: AgentView, world: World): Seat | null => {
  const ws = world.workstreams.find((w) => w.threadIds.includes(a.id));
  return ws ? { wsId: ws.id, ideaId: a.ideaId ?? null } : null;
};

export function chatOptions(ideaId: string, currentId: string | null, ws: WorkstreamView, world: World): ChatOption[] {
  const mains = new Set(world.workstreams.map((w) => w.mainId));
  const order = (o: ChatOption) => (o.seat === null ? 0 : o.seat.wsId === ws.id ? 1 : 2);
  return eligibleThreadCandidates(ideaId, currentId, ws, world.agents, world.workstreams)
    // A worker belongs to its task, and another workstream's Main cannot be taken away from it.
    .filter((a) => !mains.has(a.id) && !["worker", "subagent", "coordinator"].includes(world.places.of(a).kind))
    .map((agent) => {
      const seat = seatOf(agent, world);
      const other = seat && seat.wsId !== ws.id ? world.workstreams.find((w) => w.id === seat.wsId)?.name : null;
      const idea = seat?.ideaId ? world.ideas.find((i) => i.id === seat.ideaId)?.name : null;
      const state = agent.herdr ? `pane ${agent.herdr.paneId}` : agent.lastActivityAt ? since(world.now - agent.lastActivityAt) : "";
      const note = [
        [kindName(agent), state].filter(Boolean).join(", "),
        idea && other ? `Connected to ${idea}, in ${other}` : idea ? `Connected to ${idea}` : other ? `In ${other}` : null,
        kindName(agent) === "Antigravity" ? "You can write to it here, but read it only in Antigravity" : null,
      ].filter(Boolean).join(". ");
      return { agent, note, seat };
    })
    // Free chats first, then the newest.
    .sort((a, b) => order(a) - order(b));
}

export type App = "claude" | "codex" | "agy";
export const APPS: { id: App; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "agy", label: "Antigravity" },
];

/** What a new chat needs to know. The app names a chat after its first message, so that starts with the Idea. */
export function startNote(idea: IdeaView, parent: IdeaView | null, ws: WorkstreamView, findings: readonly string[]): string {
  return [
    `${idea.name}\n\nThis chat is for one persistent agent in my project "${ws.name}"${parent ? `, under "${parent.name}"` : ""}.`,
    idea.description.trim() && `What it should find out:\n${idea.description.trim()}`,
    findings.length > 0 && `What is known so far:\n${findings.slice(0, 5).map((f) => `- ${f.trim().replace(/\s*\n\s*/g, " ")}`).join("\n")}`,
    "Tell me in a few sentences how you understand it and what you would do first. Do not start any long work yet.",
  ].filter(Boolean).join("\n\n");
}

/** A chat that appeared since the note was copied. One named after the Idea wins over the newest. */
export function newChat(options: readonly ChatOption[], app: App, known: ReadonlySet<string>, name: string): ChatOption | null {
  const fresh = options.filter((o) => o.seat === null && o.agent.source === `${app}-app` && !known.has(o.agent.key));
  const start = name.toLowerCase().slice(0, 20);
  return fresh.find((o) => o.agent.title.toLowerCase().includes(start)) ?? fresh[0] ?? null;
}

/** Puts a chat somewhere else. Null takes it out of every workstream. */
export async function moveChat(agentId: string, from: Seat | null, to: Seat | null): Promise<void> {
  const seat = async (s: Seat | null, wsId: string | undefined) => {
    if (s?.ideaId) {
      // The server refuses an Idea of a workstream that the chat is not in.
      if (wsId !== undefined && wsId !== s.wsId) await addWorkstreamThread(s.wsId, agentId);
      return void (await patchAgent(agentId, { ideaId: s.ideaId }));
    }
    // Without an Idea the chat also leaves its workstream, so it joins after that.
    await patchAgent(agentId, { ideaId: null });
    if (s) await addWorkstreamThread(s.wsId, agentId);
  };
  try {
    await seat(to, from?.wsId);
  } catch (err) {
    if (from && to && from.wsId !== to.wsId) await seat(from, to.wsId).catch(() => {}); // the first error is the one to show
    throw err;
  }
}

/** Takes back that a chat came from `seat` to `here`. `restoreHub` connects the Hub Mac chat that it replaced there. */
export async function undoConnect(agentId: string, seat: Seat | null, here: Seat, restoreHub: (() => Promise<unknown>) | null): Promise<void> {
  // The hub can refuse. Asking it first leaves the new chat in place then.
  if (restoreHub) await restoreHub();
  if (!seat) {
    await moveChat(agentId, here, null);
    // The first chat of a workstream becomes its Main, and a Main stays when it loses its Idea.
    return void (await removeWorkstreamThread(here.wsId, agentId));
  }
  if (!restoreHub) return moveChat(agentId, here, seat);
  // The chat has lost its Idea now, but it is still in this workstream if it became its Main. So it always joins its own
  // workstream again. A failure must not put it back on the Idea here: that would remove the hub chat.
  await addWorkstreamThread(seat.wsId, agentId);
  if (seat.ideaId) await patchAgent(agentId, { ideaId: seat.ideaId });
}
