import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { Registry, applyRegistry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { WorkerMetrics } from "../server/workerMetrics.ts";
import type { Snapshot } from "../shared/types.ts";

it.each([false, true])("delivers a first prompt before session creation, observer throws = %s", async fail => {
  const home = mkdtempSync(join(tmpdir(), "metrics-"));
  const registry = new Registry(":memory:");
  const m = new WorkerMetrics();
  let now = Date.now();
  const ws = registry.createWorkstream("Fixture", null, now);
  const idea = registry.addIdea(ws.id, "Test", "", "user", false, now);
  const s: Snapshot = { generatedAt: now, agents: [], health: [
    { source: "herdr", ok: true, error: null, count: 1 }, { source: "registry", ok: true, error: null, count: 1 }],
    usage: [{ provider: "claude", plan: null, headroom: 80, updatedAt: now, stale: false, note: null, windows: [] }] };
  const pane: HerdrAgent = { pane_id: "p1", workspace_id: "w", tab_id: "t", focused: false,
    agent: "claude", agent_status: "idle", name: "worker", agent_session: null };
  const refresh = async () => {
    const order = m.beginPoll();
    const views = [herdrAgentToView(pane)];
    const rows = registry.reconcile(views, ++now, true);
    const final = finalizeKeys(views, rows);
    s.agents = applyRegistry(final.views, final.rows, registry).map(a => ({ ...a, ideaId: registry.agentIdeas().get(a.id) }));
    s.generatedAt = now;
    m.refresh(s, order);
  };
  const promptAgent = vi.fn(async () => { pane.agent_status = "working"; });
  const runtime = createDispatchRuntime({ registry, cap: 1, bindAttempts: 1, bindDelayMs: 0,
    herdr: {
      listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
      listTabs: async () => [{ workspace_id: "w", tab_id: "t", label: "workers" }],
      listPanes: async () => [{ pane_id: "p1", tab_id: "t", agent: null }],
      createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
      getAgent: async () => pane, readAgent: async () => "", startAgent: async (_p, name) => { pane.name = name; },
      waitForAgentReady: async () => pane, promptAgent,
    },
    onAssignment: (a, workstream, node, at) => {
      if (fail) throw Error("no metrics");
      m.assigned(a, workstream, node, at);
    },
    getSnapshot: () => s, refresh, now: () => now, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
  });
  try {
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    s.workstreams = [workstream];
    await runtime.dispatchFromAction({ actor: { ...herdrAgentToView(pane), id: "coordinator" }, workstream,
      nodeId: idea.id, request: { kind: "claude", idea: idea.id, brief: "Private fixture", label: "fixture" } });
    expect(promptAgent).toHaveBeenCalledOnce();
    if (fail) return;
    const id = s.agents[0]!.id;
    expect(m.report().rows[0]).toMatchObject({ agentId: id, state: "waiting" });
    const sid = randomUUID();
    pane.agent_session = { value: sid };
    await refresh();
    expect(s.agents[0]!.id).toBe(id);
    expect(m.report().rows[0]?.state).toBe("working");
    const dir = join(home, "projects", "test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, sid + ".jsonl"), JSON.stringify({ timestamp: new Date(now).toISOString(),
      sessionId: sid, type: "assistant", message: { type: "message", model: "fixture", content: [],
        usage: { input_tokens: 5, cache_read_input_tokens: 6, cache_creation_input_tokens: 2, output_tokens: 1 } } }) + "\n");
    const indexer = new TranscriptIndexer(registry.transcripts, { claudeDir: join(home, "projects"),
      codexDir: join(home, "empty"), onRuntimeRecord: (provider, session, record) => m.record(provider, session, record, now) });
    await indexer.scanOnce();
    pane.agent_status = "done";
    await refresh();
    expect(m.report().rows[0]).toMatchObject({ state: "quiet", sessionSample: { inputIncludingCache: 13 } });
  } finally {
    registry.close();
    rmSync(home, { recursive: true, force: true });
  }
});

it("mounts worker observations only behind the desktop bearer header", async () => {
  const home = mkdtempSync(join(tmpdir(), "worker-http-"));
  const config = join(home, ".config", "agent-manager");
  const token = randomUUID();
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "token"), token, { mode: 0o600 });
  const server = spawn(process.execPath, ["server/main.ts"], {
    env: { HOME: home, PATH: home, AM_PORT: "0", AM_REGISTRY: join(home, "db"), AM_HERDR_SOCKET: join(home, "no.sock") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(server, "close");
  let url = "";
  server.stdout.on("data", chunk => { url ||= /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(String(chunk))?.[1] ?? ""; });
  server.stderr.resume();
  try {
    await expect.poll(() => Boolean(url), { timeout: 10000 }).toBe(true);
    const route = url + "/api/worker-runs";
    expect((await fetch(route)).status).toBe(401);
    expect((await fetch(route, { headers: { Authorization: "Bearer " + token }, method: "POST" })).status).toBe(405);
    const response = await fetch(route, { headers: { Authorization: "Bearer " + token } });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ rows: [], assignments: 0 });
  } finally {
    server.kill();
    await closed;
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);

it.each([false, true])("recognizes a real stop before session binding, closed dispatch = %s", closed => {
  const registry = new Registry(":memory:");
  try {
    const metrics = new WorkerMetrics();
    const ws = registry.createWorkstream("test", null, 100);
    const pane: HerdrAgent = { pane_id: "p2", workspace_id: "w", tab_id: "t", focused: false,
      agent: "claude", agent_status: "idle", name: "unbound", agent_session: null };
    const live = [herdrAgentToView(pane)];
    const snapshot = finalizeKeys(live, registry.reconcile(live, 110, true));
    const worker = applyRegistry(snapshot.views, snapshot.rows, registry)[0]!;
    registry.markDispatched(worker.id, ws.id, "example", "example", 120);
    metrics.assigned(worker, ws.id, ws.id, 120);
    registry.recordPaneExit(worker.id, "p2", 123);
    if (closed) registry.closeDispatched(worker.id, 124);
    const row = registry.get(worker.id)!;
    const stop = stoppedHerdrView(row);
    const final = finalizeKeys([stop], new Map([[stop.key, row]]));
    const agents = applyRegistry(final.views, final.rows, registry).map(a => ({ ...a, ideaId: ws.id }));
    expect(agents[0]?.stopped?.agentSession).toBeNull();
    metrics.refresh({ agents, generatedAt: 130, health: [{ source: "herdr", ok: true, error: null, count: 0 },
      { source: "registry", ok: true, error: null, count: 1 }] });
    expect(metrics.report().rows[0]).toMatchObject({ state: "stopped", lastSeen: 130, observedWorkingMs: null,
      sessionSample: null, firstWorkingAt: null });
  } finally {
    registry.close();
  }
});
