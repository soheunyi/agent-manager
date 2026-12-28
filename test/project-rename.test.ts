// The project that reviews pull requests is renamed. Its pinned id keeps the authority, and no other workstream gets it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({} as { host?: { main(): unknown } }));
vi.mock("../server/mergeQueue.ts", async original => ({ ...await original<object>(),
  mergeQueue: (_binding: unknown, host: { main(): unknown }) => { seen.host = host; return vi.fn(); } }));
import { localTrial } from "../server/localTrial.ts";
import { Registry } from "../server/registry.ts";
import { inspectStoppedMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { isReviewProject, sameProject } from "../server/reviewProject.ts";
import { serverReviewHost } from "../server/serverReviewHost.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { workersOn } from "../server/workersOn.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { herdrView, view } from "./helpers.ts";

const OLD = "Agent Manager", NEW = "Project Atlas";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); vi.unstubAllEnvs(); });

/** An active profile whose review project has this name, and a second registered project. */
function profile(name: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "am-rename-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(key, undefined);
  const log = (id: string) => join(home, ".codex/sessions", "rollout-" + id + ".jsonl");
  mkdirSync(join(home, ".codex/sessions"), { recursive: true });
  const source = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  cleanup.push(() => source.close());
  source.exec("CREATE TABLE threads(id,originator,archived,thread_source,rollout_path);CREATE TABLE thread_spawn_edges(child_thread_id)");
  for (const id of ["one", "two", "main", "main2"]) {
    source.prepare("INSERT INTO threads VALUES(?,'Codex Desktop',0,'user',?)").run(id, log(id));
    writeFileSync(log(id), "\n");
  }
  reserveServiceProfile().close();
  execFileSync("python3", ["-I", "-B", "-c",
    "import sys;sys.path.insert(0,'plugin/skills/agent-manager');import pr_review as r\nwith r.ledger() as db: pass"],
    { env: { HOME: home, PATH: process.env.PATH } });
  const registry = new Registry(join(home, ".config/agent-manager/registry.db"));
  cleanup.push(() => registry.close());
  const chat = (id: string) => view({ key: "codex-app:" + id, source: "codex-app", kind: "codex" });
  const ids = registry.reconcile(["main", "main2", "one", "two"].map(chat), 1, true);
  const agent = (id: string) => ids.get("codex-app:" + id)!.id;
  const project = (title: string, thread: string, main: string) => {
    const id = registry.createWorkstream(title, main).id;
    const idea = registry.addIdea(id, "Idea", "", "user", false).id;
    registry.setAgentIdea(agent(thread), idea, "user");
    return { id, owner: { workstream: id, agent: agent(thread), idea, threadId: thread } };
  };
  const own = project(name, "one", agent("main")), other = project("Transport", "two", agent("main2"));
  const operator = trialOperator(() => true);
  const mode = operator.extend(operator.activate(operator.stage({ workstream: own.id }, 0), [own.owner]),
    { workstream: other.id, project: "Transport" }, [other.owner]);
  const stored = () => JSON.stringify([inspectStoppedMode().mode, registry.getDatabase().prepare("SELECT * FROM local_trial").all(),
    registry.getDatabase().prepare("SELECT * FROM idea_owner_pins ORDER BY generation").all()]);
  function start() {
    const reservation = reserveModeAwareService();
    cleanup.push(() => { if (reservation.db.isOpen) reservation.db.close(); });
    const f = fixture();
    const context = () => ({ ...f.actionCtx(), registry, agents: [], localTrial: reservation.mode!, workstreams: [] });
    let live: NonNullable<ReturnType<typeof localTrial>>;
    try {
      live = localTrial(reservation, registry, f.runtime,
        { context, live: async () => [], screen: async () => "", account: () => null, issue: vi.fn() })!;
    } catch (error) { reservation.db.close(); throw error; }
    return { live, main: () => seen.host!.main(), permits: () => live.service.owners.byIdea(own.owner.idea) !== null,
      close: async () => { await live.service.close(); reservation.db.close(); } };
  }
  return { registry, operator, mode, own, other, stored, start };
}

it.each([[OLD, NEW], [NEW, OLD]])("keeps the profile of %s after a rename to %s, without a change of stored data", async (from, to) => {
  const h = profile(from);
  const before = h.stored();
  const running = h.start();
  expect(running.main()).toMatchObject({ workstream: h.own.id });
  expect(running.permits()).toBe(true);
  h.registry.updateWorkstream(h.own.id, { name: to }); // While the server runs.
  expect(running.main()).toMatchObject({ workstream: h.own.id });
  expect(running.permits()).toBe(true);
  expect(await running.live.publish(to)).toBe(true);
  await running.close();
  expect(h.stored()).toBe(before);

  const restarted = h.start();
  expect(restarted.main()).toMatchObject({ workstream: h.own.id });
  expect(restarted.permits()).toBe(true);
  await restarted.close();
  expect(h.stored()).toBe(before);

  h.operator.rollback(h.operator.drain(h.mode));
  expect(inspectStoppedMode().mode).toBeNull();
});

it("refuses the profile under any other name, and accepts it again after the name is back", async () => {
  const h = profile(OLD);
  const running = h.start();
  h.registry.updateWorkstream(h.own.id, { name: "project-atlas" });
  expect(running.main()).toBeNull();
  expect(running.permits()).toBe(false);
  await running.close();
  expect(h.start).toThrow("identity changed");
  h.registry.updateWorkstream(h.own.id, { name: OLD });
  const again = h.start();
  expect(again.permits()).toBe(true);
  await again.close();
});

it("gives another workstream with one of the names no part of the review project", async () => {
  const h = profile(OLD);
  const copy = h.registry.createWorkstream(NEW).id;
  const running = h.start();
  expect(running.live.ws).toBe(h.own.id);
  expect(running.live.service.admit(copy)).toBe(false);
  expect(running.live.service.owners.byIdea(h.other.owner.idea)).not.toBeNull();
  h.registry.updateWorkstream(h.other.id, { name: NEW }); // A registered project cannot take the name either.
  expect(running.live.service.owners.byIdea(h.other.owner.idea)).toBeNull();
  expect(running.live.service.admit(h.other.id)).toBe(false);
  await running.close();
  expect(() => h.operator.extend(h.mode, { workstream: copy, project: NEW }, [])).toThrow();
  h.registry.updateWorkstream(h.other.id, { name: "Transport" });
  expect(() => workersOn("Transport")).not.toThrow(); // Already on.
  expect(() => workersOn(NEW)).toThrow("also reviews pull requests");
});

it("reviews only for the pinned workstream, and only while no other one has either name", async () => {
  const registry = new Registry(":memory:");
  cleanup.push(() => registry.close());
  const id = registry.createWorkstream(OLD).id;
  const list = () => (registry.getDatabase().prepare("SELECT id,name FROM workstreams").all() as { id: string; name: string }[])
    .map(w => ({ ...w, mainId: null, threadIds: [] }));
  const binding = { instance: "local", workstream: id, generation: 1 };
  const host = serverReviewHost(binding, { current: () => binding, dispatch: vi.fn(), send: vi.fn(),
    context: () => ({ registry, agents: [], parentOf: new Map(), now: Date.now, prompt: vi.fn(), workstreams: list() }) });
  const health = async () => await host.health(new AbortController().signal) as { workstream: unknown };
  expect((await health()).workstream).toMatchObject({ id, name: OLD });
  registry.updateWorkstream(id, { name: NEW });
  expect((await health()).workstream).toMatchObject({ id, name: NEW });
  for (const name of [OLD, NEW]) {
    const copy = registry.createWorkstream(name).id;
    await expect(health()).rejects.toThrow();
    registry.updateWorkstream(id, { name: "Other" }); // The copy is then the only match, but it is not the pinned one.
    await expect(health()).rejects.toThrow();
    registry.updateWorkstream(id, { name: NEW });
    registry.deleteWorkstream(copy);
    expect((await health()).workstream).toMatchObject({ id });
  }
});

it("treats only the two exact names as one project", () => {
  expect([OLD, NEW].every(isReviewProject)).toBe(true);
  for (const name of ["agent manager", "project-atlas", "Project Atlas ", "", null, undefined]) expect(isReviewProject(name)).toBe(false);
  expect(sameProject(OLD, NEW)).toBe(true);
  expect(sameProject("Transport", "Transport")).toBe(true);
  expect(sameProject("Transport", NEW)).toBe(false);
  expect(sameProject(OLD, undefined)).toBe(false);
});
