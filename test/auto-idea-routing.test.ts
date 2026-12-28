import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { initializeIdeaPins, syncLinkedIdeas } from "../server/ideaOwnership.ts";
import { localTrial } from "../server/localTrial.ts";
import { Registry } from "../server/registry.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { describeRouting } from "../server/workerRouting.ts";
import type { IdeaView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { IdeaMap } from "../web/src/IdeaMap.tsx";
import { view } from "./helpers.ts";
import { fixture } from "./idleWorkerFixture.ts";

const chat = (id: string) => view({ key: "codex-app:" + id, source: "codex-app", kind: "codex" });
afterEach(() => { vi.unstubAllEnvs(); });

it.each([
  "UPDATE agents SET ended_at=10 WHERE id=:agent",
  "UPDATE agents SET parent_id=:main WHERE id=:agent",
  "UPDATE agents SET role='executor' WHERE id=:agent",
  "UPDATE agents SET kind='claude' WHERE id=:agent",
  "DELETE FROM workstream_threads WHERE agent_id=:agent",
  "UPDATE workstreams SET main_agent_id=:agent WHERE id=:ws",
  "UPDATE workstreams SET coordinator_id=:agent WHERE id=:ws",
  "INSERT INTO dispatch_workers(agent_id,workstream_id,started_at,last_task_at) VALUES(:agent,:ws,1,1)",
  "INSERT INTO agent_ideas(agent_id,idea_id,by,at) VALUES(:main,:idea,'user',10)",
])("filters stale links before a write transaction or native probe — %s", sql => {
  const reg = new Registry(":memory:");
  try {
    const rows = reg.reconcile([chat("main"), chat("owner")], 1, true);
    const main = rows.get("codex-app:main")!.id;
    const agent = rows.get("codex-app:owner")!.id;
    const ws = reg.createWorkstream("Research", main).id;
    const idea = reg.addIdea(ws, "Review", "", "user", false).id;
    reg.setAgentIdea(agent, idea, "user");
    const db = reg.getDatabase();
    initializeIdeaPins(db);
    const change = db.prepare(sql);
    change.setAllowUnknownNamedParameters(true);
    change.run({ agent, main, ws, idea });
    const primary = vi.fn(() => true);
    // A nested BEGIN IMMEDIATE would throw, even if the later check blocked insertion.
    db.exec("BEGIN");
    syncLinkedIdeas(db, { instance: "local", enabledLocal: () => true, primary }, ws);
    db.exec("ROLLBACK");
    expect(primary).not.toHaveBeenCalled();
  } finally { reg.close(); }
});

it("discovers a member's linked chat after extending with an empty roster", async () => {
  const home = mkdtempSync(join(tmpdir(), "linked-member-"));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256","AM_CODEX_SECOND_WORKERS"])
    vi.stubEnv(key, undefined);
  mkdirSync(join(home, ".codex"));
  const native = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  native.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('owner','Codex Desktop',0,'user');`);
  native.close();
  reserveServiceProfile().close();
  const registry = new Registry(join(home, ".config/agent-manager/registry.db"));
  try {
    const agents = ["main","member","owner"].map(chat);
    const rows = registry.reconcile(agents, 1, true);
    for (const a of agents) a.id = rows.get(a.key)!.id;
    const agent = agents[2]!.id;
    const streams = ["Local","Research"].map((name, i) => {
      const mainId = agents[i]!.id;
      return { id: registry.createWorkstream(name, mainId).id, name, mainId, threadIds: [mainId] };
    });
    const member = streams[1]!;
    const idea = registry.addIdea(member.id, "Review", "", "user", false);
    member.threadIds.push(agent);
    registry.setAgentIdea(agent, idea.id, "user");
    const op = trialOperator(() => true);
    const mode = op.activate(op.stage({ workstream: streams[0]!.id }, 0), []);
    op.extend(mode, { workstream: member.id, project: member.name }, []);
    const reservation = reserveModeAwareService();
    try {
      const w = fixture();
      const snapshot: Snapshot = { generatedAt: 100, agents, workstreams: streams,
        health: (["registry","herdr"] as const).map(source => ({ source, ok: true, count: 1, error: null })),
        ideas: [{ id: idea.id, workstreamId: member.id } as IdeaView] };
      const trial = localTrial(reservation, registry, w.runtime, {
        context: () => ({ ...w.actionCtx(), agents, registry, workstreams: streams }),
        live: async () => [], screen: async () => "", account: () => null, issue: vi.fn(),
      })!;
      try {
        trial.poll(snapshot, {} as WorkerLifecycle, 100);
        await trial.service.settle();
        expect(describeRouting(streams[0]!, snapshot, trial.service).eligibleIdeas).toEqual([]);
        expect(describeRouting(member, snapshot, trial.service).eligibleIdeas).toEqual([
          expect.objectContaining({ agent, idea: idea.id, thread: "owner" }),
        ]);
      } finally { await trial.service.close(); }
    } finally { reservation.db.close(); }
  } finally { registry.close(); rmSync(home, { recursive: true, force: true }); }
});

type State = NonNullable<WorkstreamView["workerRouting"]>["state"];
function panel(state: State, selection: "root" | "linked" | "unlinked" | "missing" | "pending" | "done" | "dropped") {
  const ws: WorkstreamView = { id: "ws", name: "Test", mainId: null,
    threadIds: selection === "unlinked" ? [] : ["agent"], workerRouting: { mode: "server", state, eligibleIdeas: [] } };
  const idea: IdeaView = { id: "idea", workstreamId: ws.id, name: "Research", parentId: null,
    description: "", status: selection === "done" || selection === "dropped" ? selection : "active",
    pending: selection === "pending" ? "done" : null, latestFinding: null, rationale: null,
    pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false };
  // Keep closed parents visible with the map's default "hide done" filter.
  const child: IdeaView = { ...idea, id: "child", parentId: idea.id, status: "active", pending: null };
  const agents = selection === "missing" ? [] : [{ ...chat("owner"), id: "agent", ideaId: idea.id }];
  return renderToStaticMarkup(createElement(IdeaMap, { ws, members: agents, allAgents: agents,
    workstreams: [ws], ideas: [idea, child], selectedNodeId: selection === "root" ? ws.id : idea.id,
    onSelectNode() {}, rootFinding: null, now: 100, flash() {}, renderOpen: () => null }));
}

it("explains workstream and link states in the Idea map", () => {
  expect(panel("draining","linked")).toContain("New requests are paused.");
  for (const state of ["unavailable","stopped"] as const)
    expect(panel(state,"linked")).toContain("Worker dispatch is unavailable for this project.");
  expect(panel("active","root")).toContain("Connect a Desktop chat to a persistent agent to request workers automatically.");
  for (const state of ["pending","done","dropped"] as const)
    expect(panel("active",state)).toContain("Worker requests require an open or active agent with no pending decision.");
  for (const state of ["missing","unlinked"] as const)
    expect(panel("active",state)).toContain("Connect a Desktop chat to this agent to enable worker requests.");
});
