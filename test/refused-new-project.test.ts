// A project that the server refuses to create must leave nothing behind.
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

/** Every stored row that a new project can add or change. */
function stored() {
  const db = registry.getDatabase();
  return {
    projects: db.prepare("select * from workstreams order by id").all(),
    threads: db.prepare("select * from workstream_threads order by agent_id").all(),
  };
}

const refused: Record<string, { main: () => string; says: string }> = {
  "an unknown chat": { main: () => "no-such-agent", says: "unknown agent" },
  "a coordinator": {
    main: () => {
      const agent = localChat("coordinator");
      registry.getDatabase().prepare("update workstreams set coordinator_id = ? where id = ?").run(agent, registry.createWorkstream("Has a coordinator").id);
      return agent;
    },
    says: "a coordinator cannot be Main",
  },
  "a running worker": {
    main: () => {
      const agent = localChat("worker");
      const db = registry.getDatabase();
      const fields = db.prepare("select name, type from pragma_table_info('dispatch_workers') where \"notnull\" = 1 and dflt_value is null and name != 'agent_id'").all() as { name: string; type: string }[];
      db.prepare(`insert into dispatch_workers (${["agent_id", ...fields.map((f) => f.name)].join(", ")}) values (${["?", ...fields.map(() => "?")].join(", ")})`)
        .run(agent, ...fields.map((f) => (/int/i.test(f.type) ? 1 : "x")));
      return agent;
    },
    says: "a dispatched worker cannot be Main",
  },
};

it.each(Object.keys(refused))("saves no project when its Main would be %s", (who) => {
  const main = refused[who]!.main();
  const before = stored();
  expect(() => registry.createWorkstream("Bird calls", main)).toThrow(refused[who]!.says);
  expect(stored()).toEqual(before);
});

it("still creates a project with its Main, also from another project, or with none", () => {
  const main = localChat("main");
  const first = registry.createWorkstream("First", main);
  expect(first.main_agent_id).toBe(main);
  const second = registry.createWorkstream("Second", main);
  expect(second.main_agent_id).toBe(main);
  expect(registry.workstreamOf(main)).toBe(second.id);
  expect(registry.getWorkstream(first.id)!.main_agent_id).toBeNull();
  expect(registry.createWorkstream("Empty").main_agent_id).toBeNull();
});
