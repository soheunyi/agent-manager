// Undo after a chat of this computer replaced a Hub Mac chat: the page's own steps, against a real registry.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import type { HubChatRef } from "../shared/hubChats.ts";
import type { AgentView } from "../shared/types.ts";
import { moveChat, undoConnect, type Seat } from "../web/src/overview/ideaChat.ts";

const HUB = "hub-mac.tail.ts.net";
const REF: HubChatRef = { machine: "hub", enrollment: "e1", provider: "codex-app", session: "c1" };

let registry: Registry;
/** Requests that fail before they reach the registry. */
let broken: RegExp | null;

beforeEach(() => {
  registry = new Registry(":memory:");
  broken = null;
  vi.stubGlobal("fetch", async (path: string, init: { method: string; body?: string }) => {
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const body = JSON.parse(init.body ?? "{}") as { agentId: string; ideaId: string | null };
    const request = `${init.method} ${path}`;
    if (broken?.test(request)) return answer(500, { error: "broken" });
    try {
      const thread = /^POST \/api\/workstreams\/([^/]+)\/threads$/.exec(request);
      const left = /^DELETE \/api\/workstreams\/([^/]+)\/threads\/([^/]+)$/.exec(request);
      const agent = /^PATCH \/api\/agents\/([^/]+)$/.exec(request);
      if (thread) registry.addThread(thread[1]!, body.agentId);
      else if (left) registry.removeThread(left[1]!, left[2]!);
      else if (agent) registry.update(agent[1]!, { ideaId: body.ideaId }, new Map());
      else return answer(404, { error: request });
      return answer(200, {});
    } catch (err) {
      return answer((err as { status?: number }).status ?? 500, { error: (err as Error).message });
    }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  registry.close();
});

function localChat(session: string): string {
  const view = { key: `claude-app:${session}`, id: "", source: "claude-app", kind: "claude", title: session, status: "recent", projects: [],
    lastActivityAt: Date.now(), firstSeenAt: Date.now(), role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id: session, model: null } } as unknown as AgentView;
  return registry.reconcile([view], Date.now(), true).get(view.key)!.id;
}
const mainOf = (ws: string) => registry.getWorkstream(ws)!.main_agent_id;
const hubChatOf = (idea: string) => registry.hubChats.list().find((r) => r.ideaId === idea)?.session;
const ideaOf = (agent: string) => registry.agentIdeas().get(agent);

/** `here` has a Hub Mac chat and its workstream has no Main. `source` has a Main and maybe an Idea with the chat. */
function setup(where: "idea" | "list") {
  const ws = registry.createWorkstream("No Main").id;
  const idea = registry.addIdea(ws, "Has a hub chat", "", "user", false).id;
  registry.hubChats.connect(idea, HUB, REF, "Mel filters", { agentId: null, linkId: null });
  const source = registry.createWorkstream("Source").id;
  const main = localChat("main");
  registry.addThread(source, main);
  const agent = localChat("moved");
  registry.addThread(source, agent);
  const from = where === "idea" ? registry.addIdea(source, "Source idea", "", "user", false).id : null;
  if (from) registry.setAgentIdea(agent, from, "user");
  const here: Seat = { wsId: ws, ideaId: idea };
  const seat: Seat = { wsId: source, ideaId: from };
  const restoreHub = async () => registry.hubChats.connect(idea, HUB, REF, "Mel filters", { agentId: agent, linkId: null });
  return { ws, idea, source, main, agent, from, here, seat, restoreHub };
}

it.each(["idea", "list"] as const)("puts both workstreams back when the chat came from the other one's %s", async (where) => {
  const s = setup(where);
  await moveChat(s.agent, s.seat, s.here);
  // The first chat of a workstream becomes its Main.
  expect([mainOf(s.ws), ideaOf(s.agent), hubChatOf(s.idea)]).toEqual([s.agent, s.idea, undefined]);

  await undoConnect(s.agent, s.seat, s.here, s.restoreHub);
  expect(hubChatOf(s.idea)).toBe("c1");
  expect(mainOf(s.ws)).toBeNull();
  expect(mainOf(s.source)).toBe(s.main);
  expect(registry.workstreamOf(s.agent)).toBe(s.source);
  expect(ideaOf(s.agent)).toBe(s.from ?? undefined);
});

it("changes nothing when the hub refuses", async () => {
  const s = setup("idea");
  await moveChat(s.agent, s.seat, s.here);
  await expect(undoConnect(s.agent, s.seat, s.here, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  expect([mainOf(s.ws), ideaOf(s.agent), hubChatOf(s.idea)]).toEqual([s.agent, s.idea, undefined]);
});

it("keeps the restored hub chat when the way back stops halfway", async () => {
  const s = setup("idea");
  await moveChat(s.agent, s.seat, s.here);
  broken = /^PATCH/;
  await expect(undoConnect(s.agent, s.seat, s.here, s.restoreHub)).rejects.toThrow("broken");
  expect(hubChatOf(s.idea)).toBe("c1");
  // The chat is already in the workstream it came from, and only its Idea is missing.
  expect(registry.workstreamOf(s.agent)).toBe(s.source);
  expect([mainOf(s.ws), mainOf(s.source)]).toEqual([null, s.main]);
});

it("keeps the restored hub chat when the chat cannot leave", async () => {
  const s = setup("idea");
  await moveChat(s.agent, s.seat, s.here);
  broken = /^POST/;
  await expect(undoConnect(s.agent, s.seat, s.here, s.restoreHub)).rejects.toThrow("broken");
  expect(hubChatOf(s.idea)).toBe("c1");
  expect(registry.workstreamOf(s.agent)).toBe(s.ws);
});

it("takes a chat back to an Idea of the same workstream, or sets it free", async () => {
  const s = setup("idea");
  registry.addThread(s.ws, localChat("own main"));
  const other = registry.addIdea(s.ws, "Other", "", "user", false).id;
  const agent = localChat("neighbour");
  registry.setAgentIdea(agent, other, "user");
  const back = async () => registry.hubChats.connect(s.idea, HUB, REF, "Mel filters", { agentId: agent, linkId: null });
  const seat: Seat = { wsId: s.ws, ideaId: other };
  await moveChat(agent, seat, s.here);
  await undoConnect(agent, seat, s.here, back);
  expect([ideaOf(agent), registry.workstreamOf(agent), hubChatOf(s.idea)]).toEqual([other, s.ws, "c1"]);

  registry.setAgentIdea(agent, null, "user");
  await moveChat(agent, null, s.here);
  await undoConnect(agent, null, s.here, back);
  expect([ideaOf(agent), registry.workstreamOf(agent), hubChatOf(s.idea)]).toEqual([undefined, null, "c1"]);
});

/** Everything that Undo has to put back. */
function places() {
  const db = registry.getDatabase();
  return {
    mains: registry.listWorkstreams().map((w) => [w.name, w.main_agent_id]).sort(),
    threads: db.prepare("select workstream_id, agent_id from workstream_threads order by 1, 2").all(),
    ideas: db.prepare("select idea_id, agent_id, by from agent_ideas order by 1, 2").all(),
    hub: registry.hubChats.list().map((r) => [r.ideaId, r.machine, r.provider, r.session]),
  };
}

const COMBINATIONS = ["a hub chat", "no chat"].flatMap((had) => ["a Main", "no Main"].flatMap((main) =>
  ["nowhere", "another workstream", "an Idea of another workstream", "this workstream", "another Idea of this workstream"]
    // The first chat of a workstream is its Main, so without one there is no other chat in it.
    .filter((from) => main === "a Main" || !from.includes("this workstream"))
    .map((from) => [had, main, from] as const)));

it.each(COMBINATIONS)("puts everything back: an Idea with %s, a workstream with %s, a chat from %s", async (had, main, from) => {
  const ws = registry.createWorkstream("Here").id;
  const source = registry.createWorkstream("Source").id;
  const idea = registry.addIdea(ws, "Idea", "", "user", false).id;
  const siblings = { [ws]: registry.addIdea(ws, "Sibling", "", "user", false).id, [source]: registry.addIdea(source, "Source idea", "", "user", false).id };
  if (main === "a Main") registry.addThread(ws, localChat("main here"));
  registry.addThread(source, localChat("main there"));
  const agent = localChat("moved");
  const home = from.includes("this workstream") ? ws : source;
  const seat: Seat | null = from === "nowhere" ? null : { wsId: home, ideaId: from.includes("Idea") ? siblings[home]! : null };
  if (seat) registry.addThread(seat.wsId, agent);
  if (seat?.ideaId) registry.setAgentIdea(agent, seat.ideaId, "user");
  const hub = had === "a hub chat";
  if (hub) registry.hubChats.connect(idea, HUB, REF, "Mel filters", { agentId: null, linkId: null });
  const before = places();

  const here: Seat = { wsId: ws, ideaId: idea };
  await moveChat(agent, seat, here);
  expect(ideaOf(agent)).toBe(idea);
  expect(hubChatOf(idea)).toBeUndefined();
  await undoConnect(agent, seat, here, hub ? async () => registry.hubChats.connect(idea, HUB, REF, "Mel filters", { agentId: agent, linkId: null }) : null);
  expect(places()).toEqual(before);
});

it("keeps the restored hub chat when a chat that was nowhere cannot leave", async () => {
  const s = setup("idea");
  const agent = localChat("free");
  await moveChat(agent, null, s.here);
  broken = /^DELETE/;
  await expect(undoConnect(agent, null, s.here, async () => registry.hubChats.connect(s.idea, HUB, REF, "Mel filters", { agentId: agent, linkId: null }))).rejects.toThrow("broken");
  expect(hubChatOf(s.idea)).toBe("c1");
  expect([mainOf(s.ws), ideaOf(agent)]).toEqual([agent, undefined]);
});
