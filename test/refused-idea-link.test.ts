// A request that the server refuses must not take away the chat an Idea already has.
import { afterEach, beforeEach, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import type { AgentView } from "../shared/types.ts";

let registry: Registry;
beforeEach(() => void (registry = new Registry(":memory:")));
afterEach(() => registry.close());

function localChat(session: string): string {
  const view = { key: `claude-app:${session}`, id: "", source: "claude-app", kind: "claude", title: session, status: "recent", projects: [],
    lastActivityAt: Date.now(), firstSeenAt: Date.now(), role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id: session, model: null } } as unknown as AgentView;
  return registry.reconcile([view], Date.now(), true).get(view.key)!.id;
}

/** Every stored row that a link can change. */
function stored() {
  const db = registry.getDatabase();
  return {
    hub: registry.hubChats.list(),
    ideas: db.prepare("select * from agent_ideas order by agent_id").all(),
    threads: db.prepare("select * from workstream_threads order by agent_id").all(),
    mains: db.prepare("select id, main_agent_id from workstreams order by id").all(),
    agents: db.prepare("select id, role, role_note from agents order by id").all(),
  };
}

const refused = {
  worker: (agent: string) => {
    const db = registry.getDatabase();
    const fields = (db.prepare("select name, type from pragma_table_info('dispatch_workers') where \"notnull\" = 1 and dflt_value is null and name != 'agent_id'").all()) as { name: string; type: string }[];
    db.prepare(`insert into dispatch_workers (${["agent_id", ...fields.map((f) => f.name)].join(", ")}) values (${["?", ...fields.map(() => "?")].join(", ")})`)
      .run(agent, ...fields.map((f) => (/int/i.test(f.type) ? 1 : "x")));
  },
  coordinator: (agent: string) => {
    const other = registry.createWorkstream("Has a coordinator").id;
    registry.getDatabase().prepare("update workstreams set coordinator_id = ? where id = ?").run(agent, other);
  },
};

it.each((["worker", "coordinator"] as const).flatMap((who) => (["hub chat", "chat of this computer"] as const).map((had) => [who, had] as const)))(
  "keeps everything when a %s is refused on an Idea with a %s", (who, had) => {
    const ws = registry.createWorkstream("Bird calls").id;
    registry.addThread(ws, localChat("main"));
    const idea = registry.addIdea(ws, "Filters", "", "user", false).id;
    if (had === "hub chat") {
      registry.hubChats.connect(idea, "hub-mac.tail.ts.net", { machine: "hub", enrollment: "e1", provider: "codex-app", session: "c1" }, "Mel filters", { agentId: null, linkId: null });
    } else registry.setAgentIdea(localChat("connected"), idea, "user");
    const agent = localChat("refused");
    refused[who](agent);
    const before = stored();

    expect(() => registry.update(agent, { ideaId: idea, roleNote: "changed" }, new Map())).toThrow(`a ${who === "worker" ? "dispatched worker" : "coordinator"} cannot be`);
    expect(stored()).toEqual(before);
    expect(() => registry.setAgentIdea(agent, idea, "user")).toThrow("cannot be");
    expect(stored()).toEqual(before);
  });

it("still replaces the hub chat when the link is accepted", () => {
  const ws = registry.createWorkstream("Bird calls").id;
  const idea = registry.addIdea(ws, "Filters", "", "user", false).id;
  registry.hubChats.connect(idea, "hub-mac.tail.ts.net", { machine: "hub", enrollment: "e1", provider: "codex-app", session: "c1" }, "Mel filters", { agentId: null, linkId: null });
  const agent = localChat("free");
  registry.update(agent, { ideaId: idea }, new Map());
  expect(registry.hubChats.list()).toEqual([]);
  expect(registry.agentIdeas().get(agent)).toBe(idea);
});
