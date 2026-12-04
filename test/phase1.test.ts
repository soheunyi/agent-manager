import { describe, expect, it } from "vitest";
import { Registry, applyRegistry } from "../server/registry.ts";
import { handoff, sendMessage, setTask, type ActionContext } from "../server/actions.ts";
import { HerdrError } from "../server/herdr.ts";
import { namedGroups } from "../shared/following.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

/** Registry with the given views reconciled; returns the views with their manager IDs. */
function setup(views: AgentView[]): { reg: Registry; agents: AgentView[] } {
  const reg = new Registry(":memory:");
  const rows = reg.reconcile(views, T0, true);
  return { reg, agents: applyRegistry(views, rows) };
}

function wsView(reg: Registry): WorkstreamView[] {
  return reg.listWorkstreams().map((w) => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids }));
}

function ctx(reg: Registry, agents: AgentView[], prompt: ActionContext["prompt"] = async () => {}): ActionContext {
  const idOf = new Map(agents.map((a) => [a.key, a.id]));
  const parentOf = new Map(agents.map((a) => [a.id, a.parentKey ? (idOf.get(a.parentKey) ?? null) : null]));
  return { registry: reg, agents, parentOf, prompt, now: () => T0 + 1 };
}

describe("namedGroups", () => {
  const claude = view({ key: "claude-app:local_a", title: "Claude thread", projects: ["/x"], lastActivityAt: 5 });
  const codex = view({ key: "codex-app:t", source: "codex-app", title: "Codex thread", projects: ["/y"], lastActivityAt: 9 });
  const agy = view({ key: "agy-app:c", source: "agy-app", title: "Antigravity", projects: ["/x", "/y"] });
  const worker = view({ key: "w", parentKey: "codex-app:t", parentSource: "declared" });
  const loose = herdrView("w1:p1", "codex");

  it("groups by named workstream with Main first, and puts the rest in one group last", () => {
    const { reg, agents } = setup([claude, codex, agy, worker, loose]);
    const id = (k: string) => agents.find((a) => a.key === k)!.id;
    const w = reg.createWorkstream("theory", id("claude-app:local_a"), T0);
    reg.addThread(w.id, id("codex-app:t"), T0 + 1);
    const groups = namedGroups(agents, wsView(reg));
    expect(groups.map((g) => [g.ws?.name ?? null, g.roots.map((r) => r.agent.key)])).toEqual([
      ["theory", ["claude-app:local_a", "codex-app:t"]],
      [null, ["agy-app:c", "herdr:w1:p1"]],
    ]);
    // The worker stays under its own thread, not under Main.
    expect(groups[0]!.roots[1]!.children.map((c) => c.agent.key)).toEqual(["w"]);
  });

  it("shows a thread with several folders once, and leaves out a workstream with no thread in the snapshot", () => {
    const { reg, agents } = setup([agy]);
    const empty = reg.createWorkstream("empty", null, T0);
    const groups = namedGroups(agents, [...wsView(reg), { id: "gone", name: "gone", mainId: null, threadIds: ["x"] }]);
    expect(groups.map((g) => g.ws?.id ?? null)).toEqual([null]);
    expect(groups[0]!.roots).toHaveLength(1);
    expect(empty.name).toBe("empty");
  });

  it("applies keep to the Not linked roots only", () => {
    const { reg, agents } = setup([claude, loose]);
    reg.createWorkstream("theory", agents[0]!.id, T0);
    const groups = namedGroups(agents, wsView(reg), () => false);
    expect(groups.map((g) => g.ws?.name ?? null)).toEqual(["theory"]);
  });
});

describe("Registry workstream threads", () => {
  it("lists threads with their native IDs for the age exemption, and remembers their titles", () => {
    const codex = view({ key: "codex-app:t", source: "codex-app", app: { id: "t", model: null } });
    const { reg, agents } = setup([codex]);
    const w = reg.createWorkstream("theory", agents[0]!.id, T0);
    expect(reg.threadExternalIds().get("codex-app")).toEqual(new Set(["t"]));
    reg.rememberThreadTitles([{ id: agents[0]!.id, title: "Renamed" }]);
    expect(reg.threadRows().map((r) => [r.id, r.title])).toEqual([[agents[0]!.id, "Renamed"]]);
    expect(wsView(reg)[0]!.mainId).toBe(agents[0]!.id);
    reg.removeThread(w.id, agents[0]!.id);
    expect(reg.threadRows()).toEqual([]);
  });

  it("keeps a thread in at most one workstream, and moves Main to the next thread on removal", () => {
    const a = view({ key: "claude-app:local_a", app: { id: "local_a", model: null } });
    const b = view({ key: "claude-app:local_b", app: { id: "local_b", model: null } });
    const { reg, agents } = setup([a, b]);
    const [ida, idb] = agents.map((x) => x.id);
    const w1 = reg.createWorkstream("one", ida!, T0);
    reg.addThread(w1.id, idb!, T0 + 1);
    const w2 = reg.createWorkstream("two", null, T0 + 2);
    reg.addThread(w2.id, ida!, T0 + 3);
    expect(reg.workstreamOf(ida!)).toBe(w2.id);
    expect(reg.getWorkstream(w1.id)!.main_agent_id).toBe(idb);
  });
});

describe("task line", () => {
  it("records a task from the user through update, and rejects a non-string", () => {
    const { reg, agents } = setup([view({ key: "a" })]);
    const id = agents[0]!.id;
    reg.update(id, { task: "  write the proof  " }, new Map(), undefined, T0);
    expect(reg.latestTasks().get(id)).toMatchObject({ task: "write the proof", by: "user" });
    expect(() => reg.update(id, { task: 3 as unknown as string }, new Map())).toThrow(/task/);
    reg.update(id, { task: "" }, new Map(), undefined, T0 + 1);
    expect(reg.latestTasks().has(id)).toBe(false);
  });

  it("lets an agent set its own task by herdr pane ID", () => {
    const { reg, agents } = setup([herdrView("w1:p2", "codex")]);
    const t = setTask(ctx(reg, agents), { agent: "w1:p2", task: "plots" });
    expect(t).toMatchObject({ agent_id: agents[0]!.id, task: "plots", by: agents[0]!.id });
  });
});

describe("sendMessage", () => {
  it("delivers to a herdr agent once and logs it", async () => {
    const sent: string[] = [];
    const { reg, agents } = setup([herdrView("w1:p1", "claude"), herdrView("w1:p2", "codex")]);
    const m = await sendMessage(ctx(reg, agents, async (pane, text) => void sent.push(`${pane} ${text}`)), {
      from: "w1:p1",
      to: "w1:p2",
      text: "hi",
    });
    expect(m.outcome).toBe("submitted");
    expect(sent).toEqual(["w1:p2 hi"]);
  });

  it("queues a desktop message and logs a blocked herdr send after one attempt", async () => {
    let calls = 0;
    const { reg, agents } = setup([herdrView("w1:p1", "claude"), view({ key: "claude-app:local_a" })]);
    const failing = ctx(reg, agents, async () => {
      calls++;
      throw new HerdrError("agent_blocked", "waiting");
    });
    const toApp = await sendMessage(failing, { from: "w1:p1", to: "claude-app:local_a", text: "hi" });
    expect(toApp).toMatchObject({ outcome: "queued", error: null });
    const toPane = await sendMessage(failing, { from: "claude-app:local_a", to: "w1:p1", text: "hi" });
    expect(toPane).toMatchObject({ outcome: "error", error: "the recipient is waiting at an approval or question" });
    expect(calls).toBe(1);
  });
});

describe("handoff", () => {
  const parent = herdrView("w1:p1", "claude");
  const next = herdrView("w1:p2", "claude");
  const worker = { ...herdrView("w1:p3", "codex"), parentKey: "herdr:w1:p1", parentSource: "declared" as const };

  it("changes the parent after one delivered message, and records the change", async () => {
    const { reg, agents } = setup([parent, next, worker]);
    const res = await handoff(ctx(reg, agents), { actor: "w1:p1", worker: "w1:p3", to: "w1:p2", note: "plots" });
    expect(res.change).toMatchObject({ outcome: "applied", kind: "handoff", new_parent_id: agents[1]!.id });
    expect(reg.get(agents[2]!.id)!.parent_id).toBe(agents[1]!.id);
    expect(res.message?.text).toMatch(/now reports to you\. Note: plots/);
  });

  it("keeps the old parent when delivery fails", async () => {
    const { reg, agents } = setup([parent, next, worker]);
    const before = reg.get(agents[2]!.id)!.parent_id;
    const res = await handoff(
      ctx(reg, agents, async () => {
        throw new HerdrError("timeout", "slow");
      }),
      { actor: "w1:p1", worker: "w1:p3", to: "w1:p2" },
    );
    expect(res.change.outcome).toBe("delivery_failed");
    expect(reg.get(agents[2]!.id)!.parent_id).toBe(before);
  });

  it("rejects an actor that is not the current parent, and a handoff to an app thread fails delivery", async () => {
    const app = view({ key: "claude-app:local_a" });
    const { reg, agents } = setup([parent, next, worker, app]);
    const wrong = await handoff(ctx(reg, agents), { actor: "w1:p2", worker: "w1:p3", to: "w1:p2" });
    expect(wrong.change.outcome).toBe("rejected");
    const toApp = await handoff(ctx(reg, agents), { actor: "w1:p1", worker: "w1:p3", to: "claude-app:local_a" });
    expect(toApp.change.outcome).toBe("delivery_failed");
    expect(reg.inbox(agents[3]!.id)).toEqual([]);
  });
});
