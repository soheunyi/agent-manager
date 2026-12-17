import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { initializeIdeaPins, pinIdeaOwner, type LocalPolicy } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { localIdeaService } from "../server/localIdeaService.ts";
import { localTrial } from "../server/localTrial.ts";
import { Registry } from "../server/registry.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { describeRouting } from "../server/workerRouting.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";
import type { Snapshot } from "../shared/types.ts";
import { view } from "./helpers.ts";
import { fixture } from "./idleWorkerFixture.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllEnvs();
});

const desktop = (id: string, kind: "codex" | "claude" | "agy" = "codex") =>
  view({ key: kind + "-app:" + id, source: `${kind}-app`, kind });
const health: Snapshot["health"] = (["registry", "herdr"] as const).map(source => ({ source, ok: true, count: 1, error: null }));
const claude = "local_11111111-1111-1111-1111-111111111111";
const agy = "22222222-2222-2222-2222-222222222222";

function setup(phase: "active" | "draining" = "active") {
  const w = fixture(1);
  w.advance(Date.now());
  const { registry } = w;
  const db = registry.getDatabase();
  const ws = w.ws.id;
  const chats = [desktop("main"), desktop("first"), desktop("second"), desktop(claude,"claude"), desktop(agy,"agy")];
  const ids = registry.reconcile(chats, 1, true);
  const [main, first, second, c, a] = chats.map(chat => ids.get(chat.key)!.id) as [string,string,string,string,string];
  registry.addThread(ws, main);
  registry.setAgentIdea(first, w.idea.id, "user");
  initializeIdeaPins(db);
  initializeMapReceipts(db);
  const profile: LocalPolicy = { instance: "local", enabledLocal: id => id === ws,
    primary: id => ["first","second"].includes(id), claude: id => id === claude, agy: id => id === "agy:" + agy };
  const turn = { id: "verified", status: "inProgress", items: [] as unknown[] };
  const service = localIdeaService({
    registry, runtime: w.runtime, profile, phase, workstream: ws, machine: "local", path: ":memory:",
    live: async () => [...w.occupants.values()], account: () => null, issue: vi.fn(), alert: async () => {},
    read: async () => turn, reply: async (_intent, _result, guard) => guard(),
  });
  cleanup.push(() => service.close());
  w.snapshot.workstreams![0]!.coordinatorId = null;
  w.snapshot.health = health;
  const start = () => service.recover(w.snapshot, {} as WorkerLifecycle);
  const add = (agent: string) => {
    const idea = registry.addIdea(ws, "Another", "", "user", false).id;
    registry.setAgentIdea(agent, idea, "user");
    return idea;
  };
  return { w, registry, db, ws, first, second, c, a, service, profile, turn, start, add };
}

it("keeps old generations and automatically binds primary Desktop links, including late native verification", () => {
  const { w, db, ws, first, second, c, a, profile, service, start, add } = setup();
  const existing = pinIdeaOwner(db, profile, { workstream: ws, idea: w.idea.id, agent: first, threadId: "first" });
  const secondIdea = add(second);
  const verify = profile.primary;
  profile.primary = id => id === "first";
  const claudeIdea = add(c);
  start();
  expect(service.owners.byIdea(secondIdea)).toBeNull();
  const cPin = service.owners.byIdea(claudeIdea)!;
  expect(cPin).toMatchObject({ threadId: claude, agent: c });
  profile.primary = verify;
  const agyIdea = add(a);
  service.syncLinks(ws);
  expect(service.owners.byThread("agy:" + agy)?.idea).toBe(agyIdea);
  expect(service.owners.byIdea(secondIdea)?.threadId).toBe("second");
  expect(service.owners.byIdea(claudeIdea)).toEqual(cPin);
  expect(service.owners.byThread("first")?.generation).toBe(existing);
});

it("admits a verified replacement before the next poll and never revives the old generation", async () => {
  const { w, registry, ws, first, second, service, turn, start, c, add } = setup();
  start();
  const old = service.owners.target(ws, "idea:" + w.idea.id)!;
  expect(old.agent).toBe(first);
  const unrelated = add(c);
  registry.setAgentIdea(second, w.idea.id, "user");
  const raw = JSON.stringify({ op: "dispatch", key: "probe", label: "probe", brief: "Inspect fixture", kind: "claude" });
  const receive = (thread: string) => service.requests.receive("token", "Bearer token", { thread, raw });
  const result = await receive("second");
  if (result.status !== 202) throw Error("missing proof challenge");
  expect(service.owners.byIdea(unrelated)).toBeNull();
  expect(w.promptAgent).not.toHaveBeenCalled();
  const command = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + raw + "'";
  turn.items = [{ type: "commandExecution", id: "one", command: "/bin/zsh -lc " + JSON.stringify(command),
    source: "unifiedExecStartup", aggregatedOutput: result.marker + "\n", status: "completed", exitCode: 0,
    startedAtMs: Date.now() - 5000, completedAtMs: Date.now() }];
  await result.settled;
  await service.settle();
  expect(w.promptAgent).toHaveBeenCalledOnce();
  expect((await receive("first")).status).toBe(403);
  registry.setAgentIdea(second, null, "user");
  expect((await receive("second")).status).toBe(403);
  registry.setAgentIdea(first, w.idea.id, "user");
  service.syncLinks(ws);
  expect(service.owners.byThread("first")!.generation).toBeGreaterThan(old.generation);
  expect(service.owners.permits(old)).toBe(false);
});

it("does not grant links during drain or before recovery", () => {
  const { ws, start, service } = setup("draining");
  service.syncLinks(ws);
  expect(service.owners.byThread("first")).toBeNull();
  start();
  service.syncLinks(ws);
  expect(service.owners.byThread("first")).toBeNull();
});

it("never grants worker-assigned links, pending proposals or out-of-scope workstreams", () => {
  const { registry, first, second, ws, w, service, start } = setup();
  registry.setAgentIdea(first, w.idea.id, "worker");
  const pending = registry.addIdea(ws, "Pending", "", "user", true);
  registry.setAgentIdea(second, pending.id, "user");
  start();
  expect(service.owners.byThread("first")).toBeNull();
  expect(service.owners.byThread("second")).toBeNull();
  expect(service.admit(registry.createWorkstream("Elsewhere").id)).toBe(false);
});

it("activates without a per-chat roster and discovers existing and newly linked chats on healthy polls", async () => {
  const root = mkdtempSync(join(tmpdir(), "auto-link-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("HOME", root);
  for (const name of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256","AM_CODEX_SECOND_WORKERS"])
    vi.stubEnv(name, undefined);
  mkdirSync(join(root, ".codex"));
  const native = new DatabaseSync(join(root, ".codex/state_5.sqlite"));
  native.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('first','Codex Desktop',0,'user'),('second','Codex Desktop',0,'user');`);
  native.close();
  reserveServiceProfile().close();
  const registry = new Registry(join(root, ".config/agent-manager/registry.db"));
  cleanup.push(() => registry.close());
  const chats = ["main", "first", "second"].map(id => desktop(id));
  const ids = registry.reconcile(chats, 1, true);
  const mainId = ids.get("codex-app:main")!.id;
  const ws = registry.createWorkstream("Research", mainId);
  const idea = registry.addIdea(ws.id, "Review", "", "user", false);
  const link = (thread: string) => registry.setAgentIdea(ids.get("codex-app:" + thread)!.id, idea.id, "user", 10);
  link("first");
  const op = trialOperator(() => true);
  op.activate(op.stage({ workstream: ws.id }, 0), []);
  const reservation = reserveModeAwareService();
  cleanup.push(() => reservation.db.close());
  const w = fixture();
  const stream = { id: ws.id, name: ws.name, mainId, threadIds: [mainId], coordinatorId: null };
  const snapshot = { generatedAt: 100, agents: chats, health, workstreams: [stream],
    ideas: [{ id: idea.id, workstreamId: ws.id }] } as Snapshot;
  const live = localTrial(reservation, registry, w.runtime, {
    context: () => ({ ...w.actionCtx(), registry, agents: chats, workstreams: [stream] }),
    live: async () => [], screen: async () => "", account: () => null, issue: vi.fn(),
  })!;
  cleanup.push(() => live.service.close());
  const poll = () => live.poll(snapshot, {} as WorkerLifecycle, 100);
  const route = () => describeRouting(stream, snapshot, live.service).eligibleIdeas;
  expect(route()).toEqual([]);
  poll();
  const before = route();
  expect(before).toEqual([expect.objectContaining({ thread: "first", idea: idea.id })]);
  poll();
  expect(route()).toEqual(before);
  link("second");
  expect(route()).toEqual([]);
  poll();
  expect(route()).toEqual([expect.objectContaining({ thread: "second", idea: idea.id })]);
  expect(route()[0]!.generation).toBeGreaterThan(before[0]!.generation);
  await live.service.settle();
});
