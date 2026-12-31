import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { renderToStaticMarkup } from "react-dom/server";
import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import { applyHerdrHealth, classifyHerdrPresence, hasActiveHerdrRegistryState } from "../server/herdrStatus.ts";
import { describeRouting, describeWorkerStatus } from "../server/workerRouting.ts";
import { createLocalMapService } from "../server/localMapService.ts";
import { localTrial, trialStore } from "../server/localTrial.ts";
import { ExecutionStore } from "../server/executionStore.ts";
import { Registry } from "../server/registry.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { MainPicker } from "../web/src/MainPicker.tsx";
import * as webApi from "../web/src/api.ts";
import { emptyBox, fixture } from "./idleWorkerFixture.ts";
import { herdrView, view } from "./helpers.ts";

const TOKEN = "fixture".repeat(6);
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeHome(prefix = "h-") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256"]) {
    vi.stubEnv(key, undefined);
  }
  mkdirSync(join(home, ".codex"), { recursive: true });
  const codex = new DatabaseSync(join(home, ".codex", "state_5.sqlite"));
  codex.exec(`CREATE TABLE threads(
      id TEXT, cwd TEXT, title TEXT, name TEXT, model TEXT, updated_at_ms INTEGER,
      updated_at TEXT, agent_nickname TEXT, source TEXT, archived INTEGER,
      thread_source TEXT, originator TEXT
    );
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT);`);
  const addCodexThread = (id: string, opts?: { archived?: number; childOf?: string }) => {
    codex.prepare(
      "INSERT INTO threads VALUES(?,?,?,NULL,NULL,?,NULL,NULL,NULL,?,'user','Codex Desktop')",
    ).run(id, home, id, Date.now(), opts?.archived ?? 0);
    if (opts?.childOf) {
      codex.prepare("INSERT INTO thread_spawn_edges VALUES(?,?,'active')").run(opts.childOf, id);
    }
  };
  reserveServiceProfile().close();
  const configDir = join(home, ".config", "agent-manager");
  const registryFile = join(configDir, "registry.db");
  writeFileSync(join(configDir, "token"), TOKEN, { mode: 0o600 });
  const registry = new Registry(registryFile);
  cleanups.push(() => {
    registry.close();
    if (codex.isOpen) codex.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, configDir, registryFile, registry, codex, addCodexThread };
}

async function startCodexProxy(home: string) {
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(proxy, "listening");
  const addr = proxy.address();
  if (!addr || typeof addr !== "object") throw Error("Invalid proxy address");
  const activeCommands = new Map<string, { raw: string; marker: string; itemId: string }>();
  const receipts: Array<{ threadId?: string; raw: string; parsed: unknown }> = [];
  let seq = 0;

  proxy.on("connection", ws => ws.on("message", data => {
    const { id, method, params } = JSON.parse(data.toString());
    if (!id) return;
    let result: unknown = {};
    if (method === "thread/read") {
      result = { thread: { id: params?.threadId, status: { type: "active" } } };
    } else if (method === "thread/turns/list") {
      const cmd = activeCommands.get(params?.threadId);
      result = {
        data: [{
          id: "turn-" + params?.threadId,
          status: "inProgress",
          items: cmd ? [{
            type: "commandExecution",
            id: cmd.itemId,
            source: "unifiedExecStartup",
            status: "completed",
            exitCode: 0,
            command: "/bin/zsh -lc " + JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + cmd.raw + "'"),
            aggregatedOutput: cmd.marker + "\n",
            startedAtMs: Date.now() - 2000,
            completedAtMs: Date.now(),
          }] : [],
        }],
      };
    } else if (method === "thread/inject_items") {
      const outputItem = Array.isArray(params?.items)
        ? params.items.find((i: { type?: string; output?: string }) => i?.type === "function_call_output")
        : null;
      let reply: unknown = null;
      if (outputItem?.output) {
        try { reply = JSON.parse(outputItem.output).untrusted ?? JSON.parse(outputItem.output); }
        catch { reply = outputItem.output; }
      }
      receipts.push({ threadId: params?.threadId, raw: JSON.stringify(params), parsed: reply ?? params });
    }
    ws.send(JSON.stringify({ id, result }));
  }));

  writeFileSync(
    join(home, "codex"),
    `#!${process.execPath}\nconst net=require('node:net');const s=net.connect(${addr.port},'127.0.0.1');process.stdin.pipe(s).pipe(process.stdout);`,
    { mode: 0o700 },
  );
  cleanups.push(() => {
    for (const c of proxy.clients) c.terminate();
    proxy.close();
  });
  return {
    receipts,
    confirm(threadId: string, raw: string, marker: string) {
      activeCommands.set(threadId, { raw, marker, itemId: "cmd-" + (++seq) });
    },
    clear(threadId: string) {
      activeCommands.delete(threadId);
    },
  };
}

interface FakePane {
  pane_id: string;
  workspace_id: string;
  tab_id: string;
  agent: string | null;
  name: string;
  focused: boolean;
  agent_session?: { value: string };
  interactive_ready: boolean;
  agent_status: string;
  completion_seq?: number;
  state_change_seq?: number;
}

async function createFakeHerdr(socketPath: string, initialPanes: FakePane[]) {
  const panes = [...initialPanes];
  let extraShells: Array<{ pane_id: string; tab_id: string; agent: null }> = [];
  const tails = new Map<string, string>();
  const prompts: Array<{ pane: string; text: string }> = [];
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  let nextWorkerNum = 1;

  async function start() {
    if (server) return;
    if (existsSync(socketPath)) unlinkSync(socketPath);
    server = createServer(conn => {
      sockets.add(conn);
      conn.on("close", () => sockets.delete(conn));
      conn.on("error", () => {});
      let partial = "";
      conn.on("data", chunk => {
        partial += chunk;
        while (partial.includes("\n")) {
          const line = partial.slice(0, partial.indexOf("\n"));
          partial = partial.slice(line.length + 1);
          const { id, method, params: p } = JSON.parse(line);
          let result: unknown = {};
          if (method === "workspace.list") result = { workspaces: [{ workspace_id: "w", label: "Work" }] };
          else if (method === "tab.list") result = { tabs: [{ tab_id: "workers", workspace_id: "w", label: "workers" }] };
          else if (method === "pane.list") result = { panes: [...panes, ...extraShells] };
          else if (method === "agent.list") result = { agents: panes };
          else if (method === "agent.get") result = { agent: panes.find(a => a.pane_id === p.target) };
          else if (method === "agent.read") result = { text: tails.get(p.target) ?? emptyBox };
          else if (method === "agent.start") {
            extraShells = extraShells.filter(s => s.pane_id !== p.pane_id);
            panes.push({
              pane_id: p.pane_id,
              workspace_id: "w",
              tab_id: "workers",
              name: p.name,
              agent: p.kind,
              focused: false,
              agent_session: { value: "worker-session-" + (nextWorkerNum++) },
              interactive_ready: true,
              agent_status: "idle",
              completion_seq: 1,
              state_change_seq: 1,
            });
          } else if (method === "agent.prompt") {
            prompts.push({ pane: p.target, text: p.text });
            const pane = panes.find(a => a.pane_id === p.target);
            if (pane) {
              pane.agent_status = "working";
              pane.state_change_seq = (pane.state_change_seq ?? 1) + 1;
            }
          } else if (method === "events.subscribe") {
            result = { type: "subscribed" };
          }
          conn.write(JSON.stringify({ id, result }) + "\n");
        }
      });
    });
    server.listen(socketPath);
    await once(server, "listening");
  }

  async function stop() {
    if (!server) return;
    const s = server;
    server = null;
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    await new Promise<void>(resolve => s.close(() => resolve()));
    if (existsSync(socketPath)) unlinkSync(socketPath);
  }

  cleanups.push(() => stop());
  await start();
  return {
    panes,
    tails,
    prompts,
    setExtraShells(shells: Array<{ pane_id: string; tab_id: string; agent: null }>) {
      extraShells = [...shells];
    },
    start,
    stop,
  };
}

describe("Herdr presence classification and routing metadata", () => {
  it("distinguishes unused optional Herdr from real disconnects and outages", () => {
    expect(classifyHerdrPresence({
      herdrOk: true, errorCode: null, errorMessage: null,
      workersConfigured: false, herdrSeenLive: false, hasActiveHerdrState: false,
    })).toBe("connected");

    // Fresh non-worker profile with ENOENT socket is cleanly unused.
    expect(classifyHerdrPresence({
      herdrOk: false, errorCode: "ENOENT", errorMessage: "connect ENOENT /tmp/herdr.sock",
      workersConfigured: false, herdrSeenLive: false, hasActiveHerdrState: false,
    })).toBe("unused");

    // Non-ENOENT errors (refused, timeout, protocol error) remain disconnected.
    expect(classifyHerdrPresence({
      herdrOk: false, errorCode: "ECONNREFUSED", errorMessage: "connect ECONNREFUSED /tmp/herdr.sock",
      workersConfigured: false, herdrSeenLive: false, hasActiveHerdrState: false,
    })).toBe("disconnected");

    // Configured workers, prior live Herdr, or active Herdr rows in registry stay disconnected.
    for (const flags of [
      { workersConfigured: true, herdrSeenLive: false, hasActiveHerdrState: false },
      { workersConfigured: false, herdrSeenLive: true, hasActiveHerdrState: false },
      { workersConfigured: false, herdrSeenLive: false, hasActiveHerdrState: true },
    ]) {
      expect(classifyHerdrPresence({
        herdrOk: false, errorCode: "ENOENT", errorMessage: "connect ENOENT /tmp/herdr.sock",
        ...flags,
      })).toBe("disconnected");
    }

    const baseHealth = [
      { source: "herdr" as const, ok: false, error: "connect ENOENT", count: 0 },
      { source: "registry" as const, ok: true, error: null, count: 2 },
    ];
    expect(applyHerdrHealth(baseHealth, "unused").map(h => h.source)).toEqual(["registry"]);
    expect(applyHerdrHealth(baseHealth, "disconnected").map(h => h.source)).toEqual(["herdr", "registry"]);
  });

  it("detects live Herdr agents and open dispatch_workers in registry", () => {
    const reg = new Registry(":memory:");
    cleanups.push(() => reg.close());
    const db = reg.getDatabase();
    expect(hasActiveHerdrRegistryState(db)).toBe(false);

    const rows = reg.reconcile([herdrView("w1:p1", "claude", "s1")], 10, true);
    const agentId = rows.get("herdr:w1:p1")!.id;
    expect(hasActiveHerdrRegistryState(db)).toBe(true);

    db.prepare("UPDATE agents SET ended_at = 20 WHERE id = ?").run(agentId);
    expect(hasActiveHerdrRegistryState(db)).toBe(false);

    const ws = reg.createWorkstream("Test", null).id;
    reg.markDispatched(agentId, ws, "demo", "brief");
    expect(hasActiveHerdrRegistryState(db)).toBe(true);
    reg.closeDispatched(agentId, 30);
    expect(hasActiveHerdrRegistryState(db)).toBe(false);
  });

  it("exposes additive managed/reason fields on describeRouting and fixes non-worker MainPicker", () => {
    const ws: WorkstreamView = { id: "ws1", name: "Alpha", mainId: null, threadIds: [] };
    const snap = (herdrOk: boolean): Snapshot => ({
      generatedAt: 1,
      agents: [],
      health: [
        ...(herdrOk ? [{ source: "herdr" as const, ok: true, error: null, count: 0 }] : []),
        { source: "registry" as const, ok: true, error: null, count: 0 },
      ],
      workstreams: [ws],
      ideas: [{
        id: "idea1", workstreamId: "ws1", parentId: null, name: "I1", description: "",
        status: "open", pending: null, latestFinding: null, rationale: null,
        pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false,
      }],
    });
    expect(describeRouting(ws, snap(false))).toEqual({
      mode: "server", state: "unavailable", eligibleIdeas: [],
    });
    expect(describeWorkerStatus(ws, snap(false))).toEqual({
      managed: false, reason: "disabled",
    });

    const svc = {
      admit: vi.fn(() => true),
      owners: { byIdea: vi.fn(() => ({ workstream: "ws1", idea: "idea1", agent: "ag1", threadId: "t1", generation: 1 })) },
    } as unknown as Parameters<typeof describeRouting>[2];

    expect(describeRouting(ws, snap(false), svc, false)).toEqual({
      mode: "server", state: "unavailable", eligibleIdeas: [],
    });
    expect(describeWorkerStatus(ws, snap(false), svc, false)).toEqual({
      managed: true, reason: "herdr-disconnected",
    });
    expect(describeRouting(ws, snap(true), svc, true)).toEqual({
      mode: "server", state: "draining", eligibleIdeas: [],
    });
    expect(describeWorkerStatus(ws, snap(true), svc, true)).toEqual({
      managed: true, reason: "draining",
    });
    expect(describeRouting(ws, snap(true), svc, false)).toEqual({
      mode: "server", state: "active",
      eligibleIdeas: [{ idea: "idea1", agent: "ag1", thread: "t1", generation: 1 }],
    });
    expect(describeWorkerStatus(ws, snap(true), svc, false)).toEqual({
      managed: true, reason: "ready",
    });
    (svc!.admit as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    expect(describeRouting(ws, snap(true), svc, false)).toEqual({
      mode: "server", state: "unavailable", eligibleIdeas: [],
    });
    (svc!.admit as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    expect(describeWorkerStatus(ws, snap(true), svc, false)).toEqual({
      managed: true, reason: "recovering",
    });

    // MainPicker: non-worker project (workerStatus.managed: false) sends ONE atomic PATCH (never addWorkstreamThread)
    // and never offers another project's Main or threads for either Set Main or Change Main.
    const addSpy = vi.spyOn(webApi, "addWorkstreamThread").mockResolvedValue({});
    const patchSpy = vi.spyOn(webApi, "patchWorkstream").mockResolvedValue({});
    const freeChat = view({ id: "c1", key: "codex-app:c1", source: "codex-app", kind: "codex", app: { id: "c1", model: null } });
    const mainA = view({ id: "ma", key: "codex-app:ma", source: "codex-app", kind: "codex", app: { id: "ma", model: null } });
    const mainB = view({ id: "mb", key: "codex-app:mb", source: "codex-app", kind: "codex", app: { id: "mb", model: null } });
    const memberB = view({ id: "tb", key: "codex-app:tb", source: "codex-app", kind: "codex", app: { id: "tb", model: null } });
    const projectB: WorkstreamView = {
      id: "wsB", name: "Project B", mainId: "mb", threadIds: ["mb", "tb"],
      workerRouting: describeRouting({ id: "wsB", name: "Project B", mainId: "mb", threadIds: ["mb", "tb"] }, snap(true), svc, false),
      workerStatus: describeWorkerStatus({ id: "wsB", name: "Project B", mainId: "mb", threadIds: ["mb", "tb"] }, snap(true), svc, false),
    };
    const nonWorkerEmpty: WorkstreamView = {
      ...ws, mainId: null, threadIds: [],
      workerRouting: describeRouting(ws, snap(false)),
      workerStatus: describeWorkerStatus(ws, snap(false)),
    };
    const setMainPicker = MainPicker({
      ws: nonWorkerEmpty,
      agents: [freeChat, mainB, memberB],
      workstreams: [nonWorkerEmpty, projectB],
      run: vi.fn(),
    });
    const setHtml = renderToStaticMarkup(setMainPicker);
    expect(setHtml).toContain('value="c1"');
    expect(setHtml).not.toContain('value="mb"');
    expect(setHtml).not.toContain('value="tb"');
    setMainPicker.props.onChange({ target: { value: "c1" } });
    expect(patchSpy).toHaveBeenCalledExactlyOnceWith("ws1", { mainAgentId: "c1" });
    expect(addSpy).not.toHaveBeenCalled();

    patchSpy.mockClear();
    const nonWorkerWithMain: WorkstreamView = { ...nonWorkerEmpty, mainId: "ma", threadIds: ["ma"] };
    const changeMainPicker = MainPicker({
      ws: nonWorkerWithMain,
      agents: [mainA, freeChat, mainB, memberB],
      workstreams: [nonWorkerWithMain, projectB],
      run: vi.fn(),
    });
    const changeHtml = renderToStaticMarkup(changeMainPicker);
    expect(changeHtml).toContain('value="c1"');
    expect(changeHtml).not.toContain('value="mb"');
    expect(changeHtml).not.toContain('value="tb"');
    changeMainPicker.props.onChange({ target: { value: "c1" } });
    expect(patchSpy).toHaveBeenCalledExactlyOnceWith("ws1", { mainAgentId: "c1" });
    expect(addSpy).not.toHaveBeenCalled();
  });

  it("enforces server-side project boundaries and rollback in changeLocalMain without breaking explicit addThread", async () => {
    const h = makeHome("ho-main-");
    for (const t of ["free-1", "free-2", "main-b", "member-b", "idea-b"]) h.addCodexThread(t);
    const views = ["free-1", "free-2", "main-b", "member-b", "idea-b"].map(t =>
      view({ key: "codex-app:" + t, source: "codex-app", kind: "codex", app: { id: t, model: null } }),
    );
    const rows = h.registry.reconcile(views, 1, true);
    const agents = views.map(v => ({ ...v, id: rows.get(v.key)!.id }));
    const idOf = (t: string) => rows.get("codex-app:" + t)!.id;

    // Empty non-worker Project A (no Main yet) and Project B (with Main, member, and Idea chat).
    const wsA = h.registry.createWorkstream("Project A", null).id;
    const wsB = h.registry.createWorkstream("Project B", idOf("main-b")).id;
    h.registry.addThread(wsB, idOf("member-b"));
    const ideaB = h.registry.addIdea(wsB, "B Idea", "", "user", false).id;
    h.registry.setAgentIdea(idOf("idea-b"), ideaB, "user");

    const { changeLocalMain } = await import("../server/changeMain.ts");

    // 1. Stale/direct attempts to steal Project B's Main, member, Idea chat, or a Hub remote chat fail with 409;
    //    Project A stays empty and Project B's Main and membership remain untouched.
    const remote = view({ id: "remote-1", key: "machine:hub:codex-app:r", source: "codex-app", kind: "codex", app: { id: "r", model: null } });
    for (const stolen of [idOf("main-b"), idOf("member-b"), idOf("idea-b"), remote.id]) {
      expect(() => changeLocalMain(h.registry, wsA, { mainAgentId: stolen }, [...agents, remote])).toThrow();
    }
    expect(h.registry.getWorkstream(wsA)?.main_agent_id).toBeNull();
    expect(h.registry.getWorkstream(wsB)?.main_agent_id).toBe(idOf("main-b"));
    expect(h.registry.workstreamOf(idOf("main-b"))).toBe(wsB);
    expect(h.registry.workstreamOf(idOf("member-b"))).toBe(wsB);
    expect(h.registry.agentIdeas().get(idOf("idea-b"))).toBe(ideaB);

    // 2. Setting the first Main of Project A with an unassigned local chat succeeds atomically.
    const firstMain = changeLocalMain(h.registry, wsA, { mainAgentId: idOf("free-1") }, agents);
    expect(firstMain.main_agent_id).toBe(idOf("free-1"));
    expect(h.registry.workstreamOf(idOf("free-1"))).toBe(wsA);

    // 3. Replacing Main of Project A still refuses Project B's Main/member and preserves both projects.
    for (const stolen of [idOf("main-b"), idOf("member-b")]) {
      expect(() => changeLocalMain(h.registry, wsA, { mainAgentId: stolen }, agents)).toThrow();
    }
    expect(h.registry.getWorkstream(wsA)?.main_agent_id).toBe(idOf("free-1"));
    expect(h.registry.getWorkstream(wsB)?.main_agent_id).toBe(idOf("main-b"));

    // 4. Mid-transaction failure rolls back BOTH addThread and updateWorkstream, preserving original links.
    expect(() => changeLocalMain(h.registry, wsA, { mainAgentId: idOf("free-2"), name: "   " }, agents)).toThrow();
    expect(h.registry.workstreamOf(idOf("free-2"))).toBeNull();
    expect(h.registry.getWorkstream(wsA)?.main_agent_id).toBe(idOf("free-1"));

    // 5. Explicit user move via Registry.addThread remains intact.
    h.registry.addThread(wsA, idOf("member-b"));
    expect(h.registry.workstreamOf(idOf("member-b"))).toBe(wsA);
    expect(h.registry.getWorkstream(wsB)?.main_agent_id).toBe(idOf("main-b"));
  });

  it("keeps role guides consistent with Herdr-optional map requests and worker-only enrollment", async () => {
    const { readFileSync } = await import("node:fs");
    const mainGuide = readFileSync(join(process.cwd(), "plugin/skills/agent-manager/main.md"), "utf8");
    const ideaGuide = readFileSync(join(process.cwd(), "plugin/skills/agent-manager/idea.md"), "utf8");
    expect(mainGuide).not.toContain("`workerRouting.state` in `whoami` must be `active` or `no-eligible-idea`");
    expect(mainGuide).toContain("without Herdr, without workers enabled, or while Herdr is disconnected");
    expect(ideaGuide).toContain("even without Herdr, without workers enabled, or while Herdr is disconnected");
    expect(ideaGuide).toContain("Worker enrollment (`state=active enrolled=yes`) is required only for worker execution");
  });
});

describe("Non-worker localMapService security and link-change fences", () => {
  it("enforces mid-turn link/Main swap invalidation, permission checks, open-worker closure guard, and Hub refusal", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const h = makeHome("ho-map-");
    h.addCodexThread("main-t");
    h.addCodexThread("main-t2");
    h.addCodexThread("idea-t");
    h.addCodexThread("other-t");
    h.addCodexThread("archived-t", { archived: 1 });
    h.addCodexThread("child-t", { childOf: "idea-t" });

    const rows = h.registry.reconcile([
      view({ key: "codex-app:main-t", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:main-t2", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:idea-t", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:other-t", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:archived-t", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:child-t", source: "codex-app", kind: "codex" }),
    ], 1, true);
    const mainId = rows.get("codex-app:main-t")!.id;
    const main2Id = rows.get("codex-app:main-t2")!.id;
    const ideaAgentId = rows.get("codex-app:idea-t")!.id;
    const otherId = rows.get("codex-app:other-t")!.id;
    const archivedId = rows.get("codex-app:archived-t")!.id;
    const childId = rows.get("codex-app:child-t")!.id;

    const ws = h.registry.createWorkstream("Solo", mainId).id;
    h.registry.addThread(ws, main2Id);
    const idea = h.registry.addIdea(ws, "Topic", "desc", "user", false).id;
    h.registry.setAgentIdea(ideaAgentId, idea, "user");
    const archivedIdea = h.registry.addIdea(ws, "Archived", "", "user", false).id;
    h.registry.setAgentIdea(archivedId, archivedIdea, "user");
    const childIdea = h.registry.addIdea(ws, "Child", "", "user", false).id;
    h.registry.setAgentIdea(childId, childIdea, "user");

    const reservation = reserveModeAwareService();
    cleanups.push(() => { if (reservation.db.isOpen) reservation.db.close(); });

    const turns = new Map<string, { id: string; status: string; items: unknown[] }>();
    const replies: Array<{ thread: string; output: object }> = [];
    const issues: string[] = [];
    const onChange = vi.fn();
    const mapSvc = createLocalMapService(reservation, h.registry, new Set(), {
      context: () => ({ registry: h.registry, agents: [], parentOf: new Map(), now: Date.now, prompt: vi.fn() }),
      issue: r => issues.push(r),
      onChange,
      read: async thread => turns.get(thread) ?? { id: "t-" + thread, status: "inProgress", items: [] },
      reply: async (intent, output, current) => {
        if (!current()) return false;
        replies.push({ thread: intent.binding.threadId, output });
        return true;
      },
    })!;
    expect(mapSvc).toBeTruthy();

    // Fails closed before registry health is confirmed.
    const findingRaw = JSON.stringify({ op: "record-finding", key: "f1", text: "Hello" });
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "idea-t", raw: findingRaw })).status).toBe(403);
    mapSvc.setRegistryHealthy(true);

    // Table is NOT created until a verified write actually executes.
    const hasReceipts = () => !!h.registry.getDatabase()
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_map_receipts'").get();
    expect(hasReceipts()).toBe(false);

    // Rejects unauthorized, archived, child, unlinked, cross-role, retired PR, and worker ops.
    expect((await mapSvc.requests.receive(TOKEN, "Bearer bad", { thread: "idea-t", raw: findingRaw })).status).toBe(401);
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "other-t", raw: findingRaw })).status).toBe(403);
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "archived-t", raw: findingRaw })).status).toBe(403);
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "child-t", raw: findingRaw })).status).toBe(403);
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "main-t", raw: findingRaw })).status).toBe(403);
    const proposeIdeaRaw = JSON.stringify({ op: "propose-idea", key: "p1", name: "New", description: "d", why: "w" });
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "idea-t", raw: proposeIdeaRaw })).status).toBe(403);
    expect((await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, {
      thread: "idea-t", raw: JSON.stringify({ op: "review-plan", key: "r1", pr: 1, head: "a".repeat(40), depth: "light", tier: "light" }),
    })).status).toBe(403);
    for (const workerRaw of [
      JSON.stringify({ op: "dispatch", key: "d1", label: "demo", brief: "do work", kind: "claude" }),
      JSON.stringify({ op: "status", key: "d1" }),
      JSON.stringify({ op: "cancel", key: "d1" }),
    ]) {
      const refused = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "idea-t", raw: workerRaw });
      expect(refused).toMatchObject({ status: 409, error: "direct workers unavailable" });
    }
    expect(hasReceipts()).toBe(false);

    // Mid-turn Idea link swap + restore invalidates in-flight proof via TEMP TRIGGER generation bump.
    turns.set("idea-t", { id: "t-idea", status: "inProgress", items: [] });
    const swapReq = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "idea-t", raw: findingRaw });
    expect(swapReq.status).toBe(202);
    if (swapReq.status !== 202) throw Error();
    // Unlink and immediately re-link the same chat before proof verifies.
    h.registry.setAgentIdea(ideaAgentId, null, "user");
    h.registry.setAgentIdea(ideaAgentId, idea, "user");
    const cmdStr = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + findingRaw + "'";
    turns.set("idea-t", {
      id: "t-idea", status: "inProgress", items: [{
        type: "commandExecution", id: "i1", source: "unifiedExecStartup",
        command: "/bin/zsh -lc " + JSON.stringify(cmdStr), aggregatedOutput: swapReq.marker + "\n",
        status: "completed", exitCode: 0, startedAtMs: Date.now() - 50, completedAtMs: Date.now(),
      }],
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await swapReq.settled;
    expect(h.registry.findings(idea)).toHaveLength(0);
    expect(issues).toContain("unconfirmed-proof");
    expect(hasReceipts()).toBe(false);

    // Mid-turn Main swap + restore invalidates in-flight propose-idea via temp.main_changes.
    turns.set("main-t", { id: "t-main", status: "inProgress", items: [] });
    const mainSwapReq = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "main-t", raw: proposeIdeaRaw });
    expect(mainSwapReq.status).toBe(202);
    if (mainSwapReq.status !== 202) throw Error();
    h.registry.updateWorkstream(ws, { mainAgentId: main2Id });
    h.registry.updateWorkstream(ws, { mainAgentId: mainId });
    const mainCmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + proposeIdeaRaw + "'";
    turns.set("main-t", {
      id: "t-main", status: "inProgress", items: [{
        type: "commandExecution", id: "i2", source: "unifiedExecStartup",
        command: "/bin/zsh -lc " + JSON.stringify(mainCmd), aggregatedOutput: mainSwapReq.marker + "\n",
        status: "completed", exitCode: 0, startedAtMs: Date.now() - 50, completedAtMs: Date.now(),
      }],
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await mainSwapReq.settled;
    expect(h.registry.listIdeas().filter(i => i.name === "New")).toHaveLength(0);

    // Open dispatched worker on the Idea blocks propose-status even in a non-worker project.
    const wRows = h.registry.reconcile([herdrView("w1:p9", "claude", "wsess")], 2, true);
    const workerId = wRows.get("herdr:w1:p9")!.id;
    h.registry.markDispatched(workerId, ws, "legacy-w", "work");
    h.registry.setAgentIdea(workerId, idea, "system");
    const closeRaw = JSON.stringify({ op: "propose-status", key: "c1", status: "done", why: "Finished" });
    turns.set("idea-t", { id: "t-close", status: "inProgress", items: [] });
    const closeReq = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "idea-t", raw: closeRaw });
    expect(closeReq.status).toBe(202);
    if (closeReq.status !== 202) throw Error();
    turns.set("idea-t", {
      id: "t-close", status: "inProgress", items: [{
        type: "commandExecution", id: "i3", source: "unifiedExecStartup",
        command: "/bin/zsh -lc " + JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + closeRaw + "'"),
        aggregatedOutput: closeReq.marker + "\n",
        status: "completed", exitCode: 0, startedAtMs: Date.now() - 50, completedAtMs: Date.now(),
      }],
    });
    await vi.advanceTimersByTimeAsync(150);
    await closeReq.settled;
    expect(h.registry.getIdea(idea)?.pending).toBeNull();
    expect(replies.at(-1)?.output).toMatchObject({ error: expect.stringContaining("not confirmed") });

    // Once that open worker closes, propose-status succeeds and privately acknowledges via pendingReceipt.
    h.registry.closeDispatched(workerId, 3);
    const closeRaw2 = JSON.stringify({ op: "propose-status", key: "c2", status: "done", why: "Finished" });
    turns.set("idea-t", { id: "t-close2", status: "inProgress", items: [] });
    const closeReq2 = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "idea-t", raw: closeRaw2 });
    expect(closeReq2.status).toBe(202);
    if (closeReq2.status !== 202) throw Error();
    turns.set("idea-t", {
      id: "t-close2", status: "inProgress", items: [{
        type: "commandExecution", id: "i4", source: "unifiedExecStartup",
        command: "/bin/zsh -lc " + JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + closeRaw2 + "'"),
        aggregatedOutput: closeReq2.marker + "\n",
        status: "completed", exitCode: 0, startedAtMs: Date.now() - 50, completedAtMs: Date.now(),
      }],
    });
    await vi.advanceTimersByTimeAsync(150);
    await closeReq2.settled;
    expect(h.registry.getIdea(idea)?.pending).toBe("done");
    expect(replies.at(-1)?.output).toMatchObject({ op: "propose-status", key: "c2", recorded: "proposal" });
    expect(onChange).toHaveBeenCalled();

    // After rejecting closure, same owner replays idempotently, but a different chat cannot reuse key "c2".
    h.registry.resolveIdea(idea, false);
    h.registry.setAgentIdea(otherId, idea, "user");
    h.registry.setAgentIdea(ideaAgentId, null, "user");
    turns.set("other-t", { id: "t-other", status: "inProgress", items: [] });
    const replayOther = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "other-t", raw: closeRaw2 });
    expect(replayOther.status).toBe(202);
    if (replayOther.status !== 202) throw Error();
    turns.set("other-t", {
      id: "t-other", status: "inProgress", items: [{
        type: "commandExecution", id: "i5", source: "unifiedExecStartup",
        command: "/bin/zsh -lc " + JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + closeRaw2 + "'"),
        aggregatedOutput: replayOther.marker + "\n",
        status: "completed", exitCode: 0, startedAtMs: Date.now() - 50, completedAtMs: Date.now(),
      }],
    });
    await vi.advanceTimersByTimeAsync(150);
    await replayOther.settled;
    expect(h.registry.getIdea(idea)?.pending).toBeNull();
    expect(replies.at(-1)?.output).toMatchObject({ error: expect.stringContaining("not confirmed") });

    // Hub mode refuses createLocalMapService completely.
    vi.stubEnv("AM_HUB_MODE", "1");
    expect(createLocalMapService(reservation, h.registry, new Set(), {
      context: () => ({ registry: h.registry, agents: [], parentOf: new Map(), now: Date.now, prompt: vi.fn() }),
      issue: vi.fn(),
    })).toBeUndefined();
  });

  it("supports Claude and Antigravity non-worker map proofs, respects excluded trial workstreams, and allows review-project rename during Herdr outage", async () => {
    vi.useFakeTimers();
    cleanups.push(() => { vi.useRealTimers(); });
    const h = makeHome("ho-multi-");
    const claudeUuid = "11111111-1111-4111-8111-111111111111";
    const claudeCli = "22222222-2222-4222-8222-222222222222";
    const claudeHostId = "local_" + claudeUuid;
    const agyUuid = "33333333-3333-4333-8333-333333333333";
    const agyThread = "agy:" + agyUuid;

    // Seed native Claude Desktop session + JSONL transcript file.
    const claudeSessionsDir = join(h.home, "Library", "Application Support", "Claude", "claude-code-sessions", "org", "proj");
    mkdirSync(claudeSessionsDir, { recursive: true });
    const projCwd = join(h.home, "proj");
    mkdirSync(projCwd, { recursive: true });
    writeFileSync(join(claudeSessionsDir, claudeHostId + ".json"), JSON.stringify({
      sessionId: claudeHostId, cliSessionId: claudeCli, cwd: projCwd, isArchived: false, lastActivityAt: Date.now(),
    }));
    const claudeLogDir = join(h.home, ".claude", "projects", projCwd.replaceAll("/", "-"));
    mkdirSync(claudeLogDir, { recursive: true });
    const claudeLogFile = join(claudeLogDir, claudeCli + ".jsonl");
    writeFileSync(claudeLogFile, "");

    // Seed native Antigravity Desktop conversation_summaries.db.
    const agyDir = join(h.home, ".gemini", "antigravity");
    mkdirSync(agyDir, { recursive: true });
    const agyDb = new DatabaseSync(join(agyDir, "conversation_summaries.db"));
    agyDb.exec(`CREATE TABLE conversation_summaries(
      conversation_id TEXT, title TEXT, status TEXT, source TEXT, workspace_uris TEXT,
      last_modified_time TEXT, killed INTEGER, nesting_depth INTEGER, parent_conversation_id TEXT, agent_name TEXT
    )`);
    agyDb.prepare("INSERT INTO conversation_summaries VALUES(?,'Agy','IDLE','','[]',?,0,0,NULL,NULL)")
      .run(agyUuid, new Date().toISOString());
    agyDb.close();

    h.addCodexThread("trial-main");
    h.addCodexThread("trial-idea");
    const rows = h.registry.reconcile([
      view({ key: "claude-app:" + claudeHostId, source: "claude-app", kind: "claude", app: { id: claudeHostId, model: null } }),
      view({ key: "agy-app:" + agyUuid, source: "agy-app", kind: "agy", app: { id: agyUuid, model: null } }),
      view({ key: "codex-app:trial-main", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:trial-idea", source: "codex-app", kind: "codex" }),
    ], 1, true);
    const claudeAgentId = rows.get("claude-app:" + claudeHostId)!.id;
    const agyAgentId = rows.get("agy-app:" + agyUuid)!.id;
    const trialMainId = rows.get("codex-app:trial-main")!.id;
    const trialIdeaAgentId = rows.get("codex-app:trial-idea")!.id;

    // Non-worker project: Claude as Main, Agy as Idea owner.
    const soloWs = h.registry.createWorkstream("Solo Notes", claudeAgentId).id;
    const soloIdea = h.registry.addIdea(soloWs, "Agy Topic", "", "user", false).id;
    h.registry.setAgentIdea(agyAgentId, soloIdea, "user");

    // Configured review project ("Project Atlas") in trialIds.
    const trialWs = h.registry.createWorkstream("Project Atlas", trialMainId).id;
    const trialIdea = h.registry.addIdea(trialWs, "Core", "", "user", false).id;
    h.registry.setAgentIdea(trialIdeaAgentId, trialIdea, "user");
    const op = trialOperator(() => true);
    const staged = op.stage({ workstream: trialWs }, 0);
    const activeMode = op.activate(staged, [{ workstream: trialWs, agent: trialIdeaAgentId, idea: trialIdea, threadId: "trial-idea" }]);

    const reservation = reserveModeAwareService();
    cleanups.push(() => { if (reservation.db.isOpen) reservation.db.close(); });
    const trialIds = new Set([trialWs]);
    const replies: Array<{ thread: string; output: object }> = [];
    const mapSvc = createLocalMapService(reservation, h.registry, trialIds, {
      context: () => ({ registry: h.registry, agents: [], parentOf: new Map(), now: Date.now, prompt: vi.fn() }),
      issue: vi.fn(),
      reply: async (intent, output, current) => {
        if (!current()) return false;
        replies.push({ thread: intent.binding.threadId, output });
        return true;
      },
    })!;
    mapSvc.setRegistryHealthy(true);

    // localMapService NEVER claims threads belonging to trialIds.
    expect(mapSvc.handlesThread("trial-main")).toBe(false);
    expect(mapSvc.handlesThread("trial-idea")).toBe(false);
    expect(mapSvc.handlesThread(claudeHostId)).toBe(true);
    expect(mapSvc.handlesThread(agyThread)).toBe(true);

    // Claude Main submits propose-idea via native Claude bash transcript receipt.
    const claudeRaw = JSON.stringify({ op: "propose-idea", key: "cl-1", name: "Claude Idea", description: "d", why: "w" });
    const claudeReq = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: claudeHostId, raw: claudeRaw });
    expect(claudeReq.status).toBe(202);
    if (claudeReq.status !== 202) throw Error();
    const claudeCmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py --claude '" + claudeRaw + "'";
    const startIso = new Date(Date.now() - 1000).toISOString();
    const endIso = new Date(Date.now() + 50).toISOString();
    writeFileSync(claudeLogFile, [
      JSON.stringify({
        type: "assistant", sessionId: claudeCli, timestamp: startIso, uuid: "u-asst",
        isSidechain: false, entrypoint: "claude-desktop", userType: "external",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu-1", name: "Bash", input: { command: claudeCmd } }] },
      }),
      JSON.stringify({
        type: "user", sessionId: claudeCli, timestamp: endIso, uuid: "u-res",
        parentUuid: "u-asst", sourceToolAssistantUUID: "u-asst",
        isSidechain: false, entrypoint: "claude-desktop", userType: "external",
        toolUseResult: { stdout: claudeReq.marker + "\n", stderr: "", interrupted: false },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-1", content: claudeReq.marker + "\n", is_error: false }] },
      }),
    ].join("\n") + "\n");
    await vi.advanceTimersByTimeAsync(150);
    await claudeReq.settled;
    expect(h.registry.listIdeas().some(i => i.workstream_id === soloWs && i.name === "Claude Idea")).toBe(true);
    expect(replies.at(-1)).toMatchObject({ thread: claudeHostId, output: { op: "propose-idea", recorded: "proposal" } });

    // Antigravity Idea chat passes lookup and worker-op 409 refusal without Herdr.
    const agyWorkerRefused = await mapSvc.requests.receive(TOKEN, "Bearer " + TOKEN, {
      thread: agyThread,
      raw: JSON.stringify({ op: "dispatch", key: "a-w1", label: "x", brief: "y", kind: "claude" }),
    });
    expect(agyWorkerRefused).toMatchObject({ status: 409, error: "direct workers unavailable" });

    // Configured review project allows "Project Atlas" -> "Agent Manager" rename during Herdr disconnect
    // (when projectActive is true), while refusing arbitrary names or inactive/draining state.
    const { renameServerProject } = await import("../server/changeMain.ts");
    const f = fixture();
    const trialStream = { id: trialWs, name: "Project Atlas", coordinatorId: null, mainId: trialMainId, threadIds: [trialMainId, trialIdeaAgentId] };
    const t = localTrial(reservation, h.registry, f.runtime, {
      context: () => ({ ...f.actionCtx(), registry: h.registry, workstreams: [trialStream], localTrial: activeMode }),
      live: async () => [], screen: async () => "", account: () => null, issue: vi.fn(),
    })!;
    cleanups.push(() => t.service.close());
    t.poll({
      generatedAt: 10, agents: [],
      health: [
        { source: "herdr", ok: false, error: "connect ENOENT", count: 0 },
        { source: "registry", ok: true, error: null, count: 2 },
      ],
      workstreams: [trialStream], ideas: [],
    }, { restored: vi.fn() } as unknown as WorkerLifecycle, 100);
    await t.service.settle();
    expect(t.service.projectActive(trialWs)).toBe(true);
    expect(t.service.admit(trialWs)).toBe(false);
    expect(renameServerProject(h.registry, trialWs, "Agent Manager", t.service.projectActive(trialWs)).name).toBe("Agent Manager");
    expect(() => renameServerProject(h.registry, trialWs, "Random Name", t.service.projectActive(trialWs))).toThrow();
    expect(() => renameServerProject(h.registry, trialWs, "Project Atlas", false)).toThrow();
  });
});

describe("Configured project Herdr disconnect, vanished-pane reconnect, draining, and TOCTOU guards", () => {
  it("keeps running/queued ledgers intact during disconnect, marks vanished pane unknown on reconnect, and blocks TOCTOU dispatch", async () => {
    const h = makeHome("ho-svc-");
    h.addCodexThread("main");
    h.addCodexThread("one");
    const coord = herdrView("p", "claude", "original");
    const wPane = herdrView("w1", "claude", "worker-sess");
    const rows = h.registry.reconcile([
      coord, wPane,
      view({ key: "codex-app:main", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:one", source: "codex-app", kind: "codex" }),
    ], 1, true);
    const mainId = rows.get("codex-app:main")!.id;
    const ownerId = rows.get("codex-app:one")!.id;
    const coordId = rows.get(coord.key)!.id;
    const workerId = rows.get(wPane.key)!.id;
    const ws = h.registry.createWorkstream("Work", mainId).id;
    h.registry.setCoordinator(ws, coordId);
    const idea = h.registry.addIdea(ws, "Idea", "", "user", false).id;
    h.registry.setAgentIdea(ownerId, idea, "user");
    h.registry.markDispatched(workerId, ws, "demo", "brief");
    h.registry.setAgentIdea(workerId, idea, "system");

    const op = trialOperator(() => true);
    const staged = op.stage({ workstream: ws }, 0);
    const activeMode = op.activate(staged, [{ workstream: ws, agent: ownerId, idea, threadId: "one" }]);
    const reservation = reserveModeAwareService();
    cleanups.push(() => { if (reservation.db.isOpen) reservation.db.close(); });

    const f = fixture();
    const alerts: unknown[] = [];
    const mainView = { ...view({ key: "codex-app:main", source: "codex-app", kind: "codex", app: { id: "main", model: null } }), id: mainId };
    const stream = { id: ws, name: "Work", coordinatorId: coordId, mainId, threadIds: [ownerId, mainId] };
    const ctx = {
      ...f.actionCtx(),
      registry: h.registry,
      prompt: vi.fn(async () => {}),
      agents: [{ ...coord, id: coordId }, { ...wPane, id: workerId }, mainView],
      workstreams: [stream],
      localTrial: activeMode,
    };
    const trial = localTrial(reservation, h.registry, f.runtime, {
      context: () => ctx,
      live: async () => [],
      screen: async () => "",
      account: () => null,
      issue: vi.fn(),
    })!;
    let trialClosed = false;
    const closeTrial = async () => { if (!trialClosed) { trialClosed = true; await trial.service.close(); } };
    cleanups.push(closeTrial);
    vi.spyOn(trial.service.scheduler, "drain").mockResolvedValue(0);

    // Seed one running attempt and one queued attempt in ExecutionStore.
    const ownerTarget = trial.service.owners.target(ws, "idea:" + idea)!;
    const runTask = trial.service.store.submitLocalTask(ownerTarget, "k-run", {
      request: { idea, label: "demo", brief: "work", kind: "claude" },
      completion: "individual",
    }).task;
    const runQueued = trial.service.store.queueAttempt({ taskId: runTask.taskId, attemptKey: "initial" });
    if (runQueued.kind !== "queued") throw Error();
    const runId = runQueued.attempt.attemptId;
    const started = trial.service.store.beginStart({
      attemptId: runId,
      worker: { worker: workerId, session: "worker-sess" },
      placement: { provider: "claude", machine: activeMode.instance, pane: "w1", accountKey: null },
    });
    if (started.kind !== "started") throw Error();
    trial.service.store.markRunning({ attemptId: runId, worker: started.attempt.worker! });

    const qTask = trial.service.store.submitLocalTask(ownerTarget, "k-q", {
      request: { idea, label: "queued", brief: "later", kind: "claude" },
      completion: "individual",
    }).task;
    const qAttempt = trial.service.store.queueAttempt({ taskId: qTask.taskId, attemptKey: "initial" });
    if (qAttempt.kind !== "queued") throw Error();

    const lifecycle = { restored: vi.fn() } as unknown as WorkerLifecycle;
    const snapDown: Snapshot = {
      generatedAt: 10,
      agents: [],
      health: [
        { source: "herdr", ok: false, error: "connect ENOENT", count: 0 },
        { source: "registry", ok: true, error: null, count: 2 },
      ],
      workstreams: [stream],
      ideas: [],
    };
    // Poll while Herdr is disconnected: activates project layer, does NOT touch running/queued attempts.
    trial.poll(snapDown, lifecycle, 100);
    await trial.service.settle();
    expect(trial.service.projectActive(ws)).toBe(true);
    expect(trial.service.admit(ws)).toBe(false);
    expect(trial.service.store.getAttempt(runId)?.state).toBe("running");
    expect(trial.service.store.getAttempt(qAttempt.attempt.attemptId)?.state).toBe("queued");
    expect(lifecycle.restored).not.toHaveBeenCalled();

    // Dispatch refused with 409 during outage.
    const dispatchRaw = JSON.stringify({ op: "dispatch", key: "new-d", label: "x", brief: "y", kind: "claude" });
    const refused = await trial.service.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "one", raw: dispatchRaw });
    expect(refused).toMatchObject({ status: 409, error: expect.stringContaining("Herdr is disconnected") });

    // Reconnect WITHOUT w1 pane (vanished): restore marks running attempt unknown (never succeeded/failed) and alerts Main.
    const snapReconnectEmpty: Snapshot = {
      generatedAt: 20,
      agents: [{ ...coord, id: coordId }],
      health: [
        { source: "herdr", ok: true, error: null, count: 1 },
        { source: "registry", ok: true, error: null, count: 2 },
      ],
      workstreams: [stream],
      ideas: [],
    };
    trial.poll(snapReconnectEmpty, lifecycle, 200);
    await trial.service.settle();
    expect(trial.service.store.getAttempt(runId)?.state).toBe("unknown");
    expect(trial.service.store.getAttempt(qAttempt.attempt.attemptId)?.state).toBe("queued");
    expect(h.registry.inbox(mainId).some(m => m.text.includes("needs a check") || m.text.includes(runId))).toBe(true);
    expect(alerts).toHaveLength(0);

    // TOCTOU race: dispatch receives 202 while Herdr is live, then Herdr disconnects before verify executes.
    const toctouReplies: object[] = [];
    const toctouTurns: unknown[] = [];
    const { localIdeaService } = await import("../server/localIdeaService.ts");
    const { localIdeaProfile } = await import("../server/localIdeaProfile.ts");
    let herdrUp = true;
    const toctouSvc = localIdeaService({
      registry: h.registry,
      runtime: f.runtime,
      profile: localIdeaProfile(reservation, h.registry),
      workstream: ws,
      phase: "active",
      machine: activeMode.instance,
      path: trialStore(activeMode.instance),
      herdrHealthy: () => herdrUp,
      live: async () => [],
      account: () => null,
      alert: async () => {},
      issue: vi.fn(),
      read: async () => ({ id: "t-toctou", status: "inProgress", items: toctouTurns }),
      reply: async (_intent, output) => { toctouReplies.push(output); return true; },
    });
    let toctouClosed = false;
    const closeToctou = async () => { if (!toctouClosed) { toctouClosed = true; await toctouSvc.close(); } };
    cleanups.push(closeToctou);
    toctouSvc.recover(snapReconnectEmpty, lifecycle, ws);
    const toctouRaw = JSON.stringify({ op: "dispatch", key: "toctou-1", label: "race", brief: "race test", kind: "claude" });
    const toctouRes = await toctouSvc.requests.receive(TOKEN, "Bearer " + TOKEN, { thread: "one", raw: toctouRaw });
    expect(toctouRes.status).toBe(202);
    if (toctouRes.status !== 202) throw Error();
    // Herdr drops BEFORE proof verifies!
    herdrUp = false;
    toctouTurns.push({
      type: "commandExecution", id: "cmd-toctou", source: "unifiedExecStartup",
      command: "/bin/zsh -lc " + JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + toctouRaw + "'"),
      aggregatedOutput: toctouRes.marker + "\n",
      status: "completed", exitCode: 0, startedAtMs: Date.now() - 50, completedAtMs: Date.now(),
    });
    await toctouRes.settled;
    expect(toctouReplies).toContainEqual(expect.objectContaining({ error: expect.stringContaining("Herdr is disconnected") }));
    // Verify NOTHING was written to ExecutionStore for key "toctou-1"!
    expect(toctouSvc.store.openAttempts(ws).map(a => a.attemptId).sort()).toEqual([qAttempt.attempt.attemptId, runId].sort());
    await closeToctou();

    // P3-2 regression: one transient failed Herdr poll during an already-started launch must NOT strand
    // the job into unknown when Herdr itself answers confirm() and send(), and restore() runs only once at startup.
    const restoreSpy = vi.spyOn(trial.service.scheduler, "restore");
    // Disconnect then reconnect again: restore() must NOT be called a second time after startup recovery.
    trial.poll(snapDown, lifecycle, 250);
    trial.poll(snapReconnectEmpty, lifecycle, 260);
    await trial.service.settle();
    expect(restoreSpy).not.toHaveBeenCalled();

    // Simulate a launch already past beginStart() whose poll flips herdrOk=false before authorize/send.
    const p32Task = trial.service.store.submitLocalTask(ownerTarget, "k-p32", {
      request: { idea, label: "p32", brief: "transient poll", kind: "claude" },
      completion: "individual",
    }).task;
    const p32Queued = trial.service.store.queueAttempt({ taskId: p32Task.taskId, attemptKey: "initial" });
    if (p32Queued.kind !== "queued") throw Error();
    const p32Id = p32Queued.attempt.attemptId;
    vi.spyOn(trial.service.scheduler, "verify").mockResolvedValue({
      machine: activeMode.instance, provider: "claude", accountKey: null, pane: "w2",
    });
    const sentPrompts: string[] = [];
    await trial.service.scheduler.local.start(ws, p32Id, {
      agent: "fresh-worker-p32", session: "worker-sess-2", pane: "w2", provider: "claude", text: "run p32",
      assign: async () => {
        const a = trial.service.store.getAttempt(p32Id)!;
        h.registry.getDatabase().prepare("INSERT INTO local_dispatch_binding VALUES(?,?,?)")
          .run("fresh-worker-p32", p32Id, a.worker!.assignment!.generation);
        // One background Herdr poll fails right after beginStart/assign while Herdr answers the launch itself.
        trial.poll(snapDown, lifecycle, 270);
      },
      send: async text => { sentPrompts.push(text); },
    });
    expect(sentPrompts).toHaveLength(1);
    expect(trial.service.store.getAttempt(p32Id)?.state).toBe("running");
    // Verify herdrOk is now false so admit() refuses NEW dispatches while the in-flight launch succeeded.
    expect(trial.service.admit(ws)).toBe(false);

    // Draining phase during Herdr disconnect still refuses project/map writes and Main changes.
    await closeTrial();
    reservation.db.close();
    // Abandon queued attempt so drain can proceed, keep unknown/running attempts open.
    const s2 = new ExecutionStore(trialStore(activeMode.instance));
    s2.abandonAttempt({ attemptId: qAttempt.attempt.attemptId, reason: "test" });
    s2.close();
    op.drain(activeMode);
    const drainingRes = reserveModeAwareService();
    cleanups.push(() => { if (drainingRes.db.isOpen) drainingRes.db.close(); });
    const drainingTrial = localTrial(drainingRes, h.registry, f.runtime, {
      context: () => ctx, live: async () => [], screen: async () => "", account: () => null, issue: vi.fn(),
    })!;
    cleanups.push(() => drainingTrial.service.close());
    drainingTrial.poll(snapDown, lifecycle, 300);
    await drainingTrial.service.settle();
    expect(drainingTrial.service.projectReady(ws)).toBe(true);
    expect(drainingTrial.service.projectActive(ws)).toBe(false);
    const mapRes = await drainingTrial.service.requests.receive(TOKEN, "Bearer " + TOKEN, {
      thread: "one", raw: JSON.stringify({ op: "record-finding", key: "drain-f", text: "blocked" }),
    });
    expect(mapRes.status).toBe(403);
  });
});

describe("End-to-end HTTP server without Herdr and across Herdr outages", () => {
  it("runs non-worker project cleanly with no Herdr: map ops, Main change, restart replay, and worker refusal", async () => {
    const h = makeHome("ho-e2e-none-");
    h.addCodexThread("main-a");
    h.addCodexThread("main-b");
    h.addCodexThread("idea-a");
    const rows = h.registry.reconcile([
      view({ key: "codex-app:main-a", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:main-b", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:idea-a", source: "codex-app", kind: "codex" }),
    ], 1, true);
    const mainA = rows.get("codex-app:main-a")!.id;
    const mainB = rows.get("codex-app:main-b")!.id;
    const ideaAgent = rows.get("codex-app:idea-a")!.id;
    const ws = h.registry.createWorkstream("Notes", mainA).id;
    const idea = h.registry.addIdea(ws, "Research", "", "user", false).id;
    h.registry.setAgentIdea(ideaAgent, idea, "user");
    const proxy = await startCodexProxy(h.home);
    const missingSocket = join(h.home, "no-herdr.sock");

    let stdout = "";
    let stderr = "";
    const spawnServer = () => {
      stdout = "";
      stderr = "";
      const child = spawn(process.execPath, ["server/main.ts"], {
        env: { HOME: h.home, PATH: h.home, AM_PORT: "0", AM_HERDR_SOCKET: missingSocket },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exit = once(child, "exit");
      child.stdout.on("data", d => { stdout += d; });
      child.stderr.on("data", d => { stderr += d; });
      return { child, exit };
    };

    let proc = spawnServer();
    cleanups.push(async () => { proc.child.kill("SIGKILL"); await proc.exit; });
    await vi.waitFor(() => expect(stdout).toContain("agent-manager on "), { timeout: 6000 });
    const base = () => /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)![1];
    const headers = { Authorization: "Bearer " + TOKEN, "content-type": "application/json" };

    // Clean unused startup: no Herdr health error, optional notice, zero watcher spam, no receipts table yet.
    await vi.waitFor(() => expect(stdout).toContain("herdr: not running (optional)"), { timeout: 6000 });
    expect(stderr).not.toContain("herdr watcher:");
    const snap = await (await fetch(base() + "/api/snapshot", { headers })).json() as Snapshot;
    expect(snap.herdrStatus).toBe("unused");
    expect(snap.health.some(entry => entry.source === "herdr")).toBe(false);
    expect(snap.health).toContainEqual(expect.objectContaining({ source: "registry", ok: true }));
    expect(snap.health).toContainEqual(expect.objectContaining({ source: "codex-app", ok: true }));
    expect(snap.workstreams?.find(w => w.id === ws)?.workerRouting).toEqual({
      mode: "server", state: "unavailable", eligibleIdeas: [],
    });
    expect(snap.workstreams?.find(w => w.id === ws)?.workerStatus).toEqual({
      managed: false, reason: "disabled",
    });
    expect(h.registry.getDatabase().prepare("SELECT 1 FROM sqlite_master WHERE name='local_map_receipts'").get()).toBeUndefined();

    // Helper for verified Codex idea-worker request.
    async function runMapOp(thread: string, payload: object) {
      const raw = JSON.stringify(payload);
      const before = proxy.receipts.length;
      const res = await fetch(base() + "/api/act/idea-worker", {
        method: "POST", headers, body: JSON.stringify({ thread, raw }),
      });
      expect(res.status).toBe(202);
      const { marker } = await res.json() as { marker: string };
      proxy.confirm(thread, raw, marker);
      await vi.waitFor(() => expect(proxy.receipts.length).toBeGreaterThan(before), { timeout: 6000 });
      proxy.clear(thread);
      return proxy.receipts.at(-1)!.parsed as Record<string, unknown>;
    }

    // 1. Main proposes a top-level idea.
    const propReply = await runMapOp("main-a", {
      op: "propose-idea", key: "m-prop-1", name: "Next Step", description: "Plan it", why: "Needed",
    });
    expect(propReply).toMatchObject({ op: "propose-idea", key: "m-prop-1", recorded: "proposal" });
    expect(h.registry.listIdeas().some(i => i.name === "Next Step" && i.pending === "new")).toBe(true);

    // 2. Idea records a finding and proposes a child.
    const findReply = await runMapOp("idea-a", {
      op: "record-finding", key: "i-find-1", text: "Verified without Herdr",
    });
    expect(findReply).toMatchObject({ op: "record-finding", key: "i-find-1", recorded: "finding" });
    expect(h.registry.findings(idea)).toMatchObject([{ text: "Verified without Herdr", by: ideaAgent }]);

    const childReply = await runMapOp("idea-a", {
      op: "propose-child", key: "i-child-1", name: "Sub Idea", description: "Sub", why: "Split",
    });
    expect(childReply).toMatchObject({ op: "propose-child", key: "i-child-1", recorded: "proposal" });
    const subIdea = h.registry.listIdeas().find(i => i.name === "Sub Idea")!;
    expect(subIdea.parent_id).toBe(idea);

    // 3. Main moves the waiting child proposal to top-level.
    const moveReply = await runMapOp("main-a", {
      op: "move-proposal", key: "m-move-1", id: subIdea.id,
    });
    expect(moveReply).toMatchObject({ op: "move-proposal", key: "m-move-1", recorded: "move" });
    expect(h.registry.getIdea(subIdea.id)?.parent_id).toBeNull();

    // 4. Worker ops refused with 409; retired PR ops refused with 403.
    const dispatchRefused = await fetch(base() + "/api/act/idea-worker", {
      method: "POST", headers,
      body: JSON.stringify({
        thread: "idea-a",
        raw: JSON.stringify({ op: "dispatch", key: "w1", label: "demo", brief: "work", kind: "claude" }),
      }),
    });
    expect(dispatchRefused.status).toBe(409);
    const prRefused = await fetch(base() + "/api/act/idea-worker", {
      method: "POST", headers,
      body: JSON.stringify({
        thread: "idea-a",
        raw: JSON.stringify({ op: "review-plan", key: "r1", pr: 1, head: "a".repeat(40), depth: "light", tier: "light" }),
      }),
    });
    expect(prRefused.status).toBe(403);

    // 5. Single atomic PATCH sets first Main on an empty non-worker project and replaces Main
    //    without stealing another project's Main or threads.
    h.addCodexThread("main-c");
    const extraRows = h.registry.reconcile([
      view({ key: "codex-app:main-c", source: "codex-app", kind: "codex" }),
    ], 2, true);
    const mainC = extraRows.get("codex-app:main-c")!.id;
    const otherWs = h.registry.createWorkstream("Other Project", mainC).id;
    const emptyWs = h.registry.createWorkstream("Fresh Project", null).id;
    // Wait for refresh so snapshot.agents includes mainC.
    await vi.waitFor(async () => {
      const s = await (await fetch(base() + "/api/snapshot", { headers })).json() as Snapshot;
      expect(s.agents.some(a => a.id === mainC)).toBe(true);
    }, { timeout: 7000 });

    // Refuses stealing Other Project's Main for either an empty project or an existing project.
    expect((await fetch(base() + `/api/workstreams/${emptyWs}`, {
      method: "PATCH", headers, body: JSON.stringify({ mainAgentId: mainC }),
    })).status).toBe(409);
    expect((await fetch(base() + `/api/workstreams/${ws}`, {
      method: "PATCH", headers, body: JSON.stringify({ mainAgentId: mainC }),
    })).status).toBe(409);
    expect(h.registry.getWorkstream(otherWs)?.main_agent_id).toBe(mainC);
    expect(h.registry.getWorkstream(emptyWs)?.main_agent_id).toBeNull();
    expect(h.registry.getWorkstream(ws)?.main_agent_id).toBe(mainA);

    // Single atomic PATCH assigns unassigned mainB as first Main of Fresh Project, then replaces Main on Notes.
    const firstMainRes = await fetch(base() + `/api/workstreams/${emptyWs}`, {
      method: "PATCH", headers, body: JSON.stringify({ mainAgentId: mainB }),
    });
    expect(firstMainRes.status).toBe(200);
    expect(await firstMainRes.json()).toMatchObject({ id: emptyWs, mainId: mainB });
    // Now mainB belongs to Fresh Project, so Notes cannot steal mainB via stale PATCH either!
    expect((await fetch(base() + `/api/workstreams/${ws}`, {
      method: "PATCH", headers, body: JSON.stringify({ mainAgentId: mainB }),
    })).status).toBe(409);
    expect(h.registry.getWorkstream(emptyWs)?.main_agent_id).toBe(mainB);
    expect(h.registry.getWorkstream(ws)?.main_agent_id).toBe(mainA);

    // 6. Restart server without Herdr: same Idea chat replays finding idempotently (no duplicate).
    proc.child.kill("SIGKILL");
    await proc.exit;
    proc = spawnServer();
    await vi.waitFor(() => expect(stdout).toContain("agent-manager on "), { timeout: 6000 });
    const replay = await runMapOp("idea-a", {
      op: "record-finding", key: "i-find-1", text: "Verified without Herdr",
    });
    expect(replay).toMatchObject({ op: "record-finding", key: "i-find-1", replayed: true });
    expect(h.registry.findings(idea)).toHaveLength(1);
    expect(stderr).not.toContain("herdr watcher:");
  }, 25000);

  it("handles configured project across live Herdr -> mid-run disconnect -> restart during disconnect -> reconnect", async () => {
    const h = makeHome("ho-e2e-out-");
    h.addCodexThread("main-1");
    h.addCodexThread("main-2");
    h.addCodexThread("idea-1");

    const coord = herdrView("p", "claude", "coord-sess");
    const rows = h.registry.reconcile([
      coord,
      view({ key: "codex-app:main-1", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:main-2", source: "codex-app", kind: "codex" }),
      view({ key: "codex-app:idea-1", source: "codex-app", kind: "codex" }),
    ], 1, true);
    const main1 = rows.get("codex-app:main-1")!.id;
    const main2 = rows.get("codex-app:main-2")!.id;
    const ideaAgent = rows.get("codex-app:idea-1")!.id;
    const coordId = rows.get(coord.key)!.id;
    const ws = h.registry.createWorkstream("Work", main1).id;
    h.registry.setCoordinator(ws, coordId);
    const idea = h.registry.addIdea(ws, "Core", "", "user", false).id;
    h.registry.setAgentIdea(ideaAgent, idea, "user");

    const op = trialOperator(() => true);
    const staged = op.stage({ workstream: ws }, 0);
    const mode = op.activate(staged, [{ workstream: ws, agent: ideaAgent, idea, threadId: "idea-1" }]);
    const storePath = trialStore(mode.instance);

    const proxy = await startCodexProxy(h.home);
    const socket = join(h.home, "h.sock");
    const herdr = await createFakeHerdr(socket, [{
      pane_id: "p", workspace_id: "w", tab_id: "c", agent: "claude", name: "coord",
      focused: false, agent_session: { value: "coord-sess" }, interactive_ready: true, agent_status: "idle",
    }]);
    herdr.setExtraShells([{ pane_id: "worker-1", tab_id: "workers", agent: null }]);

    let stdout = "";
    let stderr = "";
    const spawnServer = () => {
      stdout = "";
      stderr = "";
      const child = spawn(process.execPath, ["server/main.ts"], {
        env: { HOME: h.home, PATH: h.home, AM_PORT: "0", AM_HERDR_SOCKET: socket },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exit = once(child, "exit");
      child.stdout.on("data", d => { stdout += d; });
      child.stderr.on("data", d => { stderr += d; });
      return { child, exit };
    };

    let proc = spawnServer();
    cleanups.push(async () => { proc.child.kill("SIGKILL"); await proc.exit; });
    await vi.waitFor(() => expect(stdout).toContain("agent-manager on "), { timeout: 6000 });
    const base = () => /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)![1];
    const headers = { Authorization: "Bearer " + TOKEN, "content-type": "application/json" };

    async function verifiedCall(thread: string, payload: object) {
      const raw = JSON.stringify(payload);
      const before = proxy.receipts.length;
      const res = await fetch(base() + "/api/act/idea-worker", {
        method: "POST", headers, body: JSON.stringify({ thread, raw }),
      });
      expect(res.status).toBe(202);
      const { marker } = await res.json() as { marker: string };
      proxy.confirm(thread, raw, marker);
      await vi.waitFor(() => expect(proxy.receipts.length).toBeGreaterThan(before), { timeout: 7000 });
      proxy.clear(thread);
      return proxy.receipts.at(-1)!.parsed as Record<string, unknown>;
    }

    // Phase A (Normal live Herdr): active routing + dispatch 1 running worker.
    const liveSnap = await (await fetch(base() + "/api/snapshot", { headers })).json() as Snapshot;
    expect(liveSnap.herdrStatus).toBe("connected");
    expect(liveSnap.health).toContainEqual(expect.objectContaining({ source: "herdr", ok: true }));
    expect(liveSnap.workstreams?.find(w => w.id === ws)?.workerRouting).toMatchObject({
      mode: "server", state: "active",
    });
    expect(liveSnap.workstreams?.find(w => w.id === ws)?.workerStatus).toEqual({
      managed: true, reason: "ready",
    });

    await verifiedCall("idea-1", {
      op: "dispatch", key: "run-1", label: "demo", brief: "Run job 1", kind: "claude", completion: "individual",
    });
    await vi.waitFor(() => expect(herdr.prompts).toHaveLength(1), { timeout: 7000 });
    const runAttemptId = herdr.prompts[0]!.text.match(/att_[a-f0-9]{32}/)![0];
    await vi.waitFor(() => {
      const db = new DatabaseSync(storePath, { readOnly: true });
      try { expect(db.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(runAttemptId)?.state).toBe("running"); }
      finally { db.close(); }
    }, { timeout: 5000 });

    // Queue a second job (held because capacity/pane occupied) and a third job to cancel during outage.
    const q1Reply = await verifiedCall("idea-1", {
      op: "dispatch", key: "q-1", label: "queued1", brief: "Queued job 1", kind: "claude", completion: "individual",
    });
    const q1AttemptId = String(q1Reply.attempt);
    const q2Reply = await verifiedCall("idea-1", {
      op: "dispatch", key: "q-2", label: "queued2", brief: "Queued job 2", kind: "claude", completion: "individual",
    });
    const q2AttemptId = String(q2Reply.attempt);

    // Phase B (Mid-run Herdr Disconnect): stop fake Herdr and wait for refresh to observe outage.
    await herdr.stop();
    await vi.waitFor(async () => {
      const s = await (await fetch(base() + "/api/snapshot", { headers })).json() as Snapshot;
      expect(s.herdrStatus).toBe("disconnected");
      expect(s.health).toContainEqual(expect.objectContaining({ source: "herdr", ok: false }));
      expect(s.workstreams?.find(w => w.id === ws)?.workerRouting).toEqual({
        mode: "server", state: "unavailable", eligibleIdeas: [],
      });
      expect(s.workstreams?.find(w => w.id === ws)?.workerStatus).toEqual({
        managed: true, reason: "herdr-disconnected",
      });
    }, { timeout: 8000 });

    // Running attempt MUST remain running; queued attempts MUST remain queued; no extra prompts.
    {
      const db = new DatabaseSync(storePath, { readOnly: true });
      try {
        expect(db.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(runAttemptId)?.state).toBe("running");
        expect(db.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(q1AttemptId)?.state).toBe("queued");
        expect(db.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(q2AttemptId)?.state).toBe("queued");
      } finally { db.close(); }
    }
    expect(herdr.prompts).toHaveLength(1);

    // New dispatch refused with 409 and NOT queued into ExecutionStore.
    const refusedDispatch = await fetch(base() + "/api/act/idea-worker", {
      method: "POST", headers,
      body: JSON.stringify({
        thread: "idea-1",
        raw: JSON.stringify({ op: "dispatch", key: "outage-d", label: "nope", brief: "should fail", kind: "claude" }),
      }),
    });
    expect(refusedDispatch.status).toBe(409);
    expect(await refusedDispatch.text()).toContain("Herdr is disconnected");

    // Non-worker & durable ledger ops ALL SUCCEED during Herdr outage:
    const outageFinding = await verifiedCall("idea-1", {
      op: "record-finding", key: "out-f1", text: "Finding during outage",
    });
    expect(outageFinding).toMatchObject({ op: "record-finding", key: "out-f1", recorded: "finding" });

    const outageProp = await verifiedCall("main-1", {
      op: "propose-idea", key: "out-p1", name: "Outage Proposal", description: "Works", why: "Decoupled",
    });
    expect(outageProp).toMatchObject({ op: "propose-idea", key: "out-p1", recorded: "proposal" });

    const statusOut = await verifiedCall("idea-1", { op: "status", key: "run-1" });
    expect(statusOut).toMatchObject({ op: "status", key: "run-1", state: "running" });

    // Cancel queued job succeeds; cancel running job is refused safely.
    const cancelQ2 = await verifiedCall("idea-1", { op: "cancel", key: "q-2" });
    expect(cancelQ2).toMatchObject({ op: "cancel", key: "q-2", state: "abandoned" });
    const cancelRun = await verifiedCall("idea-1", { op: "cancel", key: "run-1" });
    expect(cancelRun).toMatchObject({ error: expect.stringContaining("Request not confirmed") });

    // propose-status STILL blocked while open attempts exist.
    const closeBlocked = await verifiedCall("idea-1", {
      op: "propose-status", key: "out-close", status: "done", why: "Too early",
    });
    expect(closeBlocked).toMatchObject({ error: expect.stringContaining("Request not confirmed") });
    expect(h.registry.getIdea(idea)?.pending).toBeNull();

    // Main change succeeds during Herdr outage!
    const mainChange = await fetch(base() + `/api/workstreams/${ws}`, {
      method: "PATCH", headers, body: JSON.stringify({ mainAgentId: main2 }),
    });
    expect(mainChange.status).toBe(200);
    expect(await mainChange.json()).toMatchObject({ id: ws, mainId: main2 });

    // Phase C (Restart Server while Herdr is STILL down!):
    // Seed an already-completed stored result pending delivery into local-*.db.
    proc.child.kill("SIGKILL");
    await proc.exit;
    {
      const pin = h.registry.getDatabase()
        .prepare("SELECT generation FROM idea_owner_pins WHERE idea=?").get(idea) as { generation: number };
      const owner = { workstream: ws, scope: "idea:" + idea, agent: ideaAgent, generation: pin.generation };
      const execStore = new ExecutionStore(storePath, { deliveryTarget: () => owner });
      try {
        const t = execStore.submitLocalTask(owner, "stored-done", {
          request: { idea, label: "done", brief: "already finished", kind: "claude" },
          completion: "individual",
        }).task;
        const qa = execStore.queueAttempt({ taskId: t.taskId, attemptKey: "initial" });
        if (qa.kind !== "queued") throw Error();
        const st = execStore.beginStart({
          attemptId: qa.attempt.attemptId,
          worker: { worker: "prior-w", session: "prior-s" },
          placement: { provider: "claude", machine: mode.instance, pane: "old-pane", accountKey: null },
        });
        if (st.kind !== "started") throw Error();
        execStore.markRunning({ attemptId: qa.attempt.attemptId, worker: st.attempt.worker! });
        execStore.recordResult({
          attemptId: qa.attempt.attemptId,
          worker: st.attempt.worker!,
          outcome: { status: "succeeded", result: "Stored result delivered without Herdr" },
        });
      } finally { execStore.close(); }
    }

    const receiptsBeforeRestart = proxy.receipts.length;
    proc = spawnServer();
    await vi.waitFor(() => expect(stdout).toContain("agent-manager on "), { timeout: 6000 });

    // Stored completed result IS delivered immediately without waiting for Herdr!
    await vi.waitFor(() => {
      expect(proxy.receipts.slice(receiptsBeforeRestart).some(r => r.raw.includes("Stored result delivered without Herdr"))).toBe(true);
    }, { timeout: 7000 });

    // Snapshot reports real outage, running/queued attempts are preserved, and map ops + Main change work immediately!
    const downSnap = await (await fetch(base() + "/api/snapshot", { headers })).json() as Snapshot;
    expect(downSnap.herdrStatus).toBe("disconnected");
    expect(downSnap.health).toContainEqual(expect.objectContaining({ source: "herdr", ok: false }));
    expect(downSnap.workstreams?.find(w => w.id === ws)?.workerRouting).toEqual({
      mode: "server", state: "unavailable", eligibleIdeas: [],
    });
    expect(downSnap.workstreams?.find(w => w.id === ws)?.workerStatus).toEqual({
      managed: true, reason: "herdr-disconnected",
    });
    const restartFinding = await verifiedCall("idea-1", {
      op: "record-finding", key: "out-f2", text: "Recorded after restart without Herdr",
    });
    expect(restartFinding).toMatchObject({ op: "record-finding", key: "out-f2", recorded: "finding" });
    const restartDispatch = await fetch(base() + "/api/act/idea-worker", {
      method: "POST", headers,
      body: JSON.stringify({
        thread: "idea-1",
        raw: JSON.stringify({ op: "dispatch", key: "outage-d2", label: "nope", brief: "still down", kind: "claude" }),
      }),
    });
    expect(restartDispatch.status).toBe(409);

    // Phase D (Herdr Reconnects!): surviving pane worker-1 finished with report; extra shell ready for q-1.
    const w1 = herdr.panes.find(p => p.pane_id === "worker-1")!;
    w1.agent_status = "done";
    w1.completion_seq = (w1.completion_seq ?? 1) + 1;
    w1.state_change_seq = (w1.state_change_seq ?? 1) + 1;
    herdr.tails.set("worker-1", `⏺ AM-RESULT ${runAttemptId} OK\n  surviving worker finished cleanly\n  AM-END\n❯`);
    herdr.setExtraShells([{ pane_id: "worker-2", tab_id: "workers", agent: null }]);
    const receiptsBeforeReconnect = proxy.receipts.length;
    await herdr.start();

    // Worker routing recovers, surviving worker result delivers once, and queued q-1 dispatches once!
    await vi.waitFor(async () => {
      const s = await (await fetch(base() + "/api/snapshot", { headers })).json() as Snapshot;
      expect(s.herdrStatus).toBe("connected");
      expect(s.workstreams?.find(w => w.id === ws)?.workerRouting).toMatchObject({
        mode: "server", state: "active",
      });
      expect(s.workstreams?.find(w => w.id === ws)?.workerStatus).toEqual({
        managed: true, reason: "ready",
      });
    }, { timeout: 10000 });

    await vi.waitFor(() => {
      expect(proxy.receipts.slice(receiptsBeforeReconnect).some(r => r.raw.includes("surviving worker finished cleanly"))).toBe(true);
    }, { timeout: 10000 });

    await vi.waitFor(() => {
      expect(herdr.prompts.some(p => p.text.includes(q1AttemptId))).toBe(true);
    }, { timeout: 10000 });

    // Exactly one prompt per dispatched job (zero duplicates!).
    expect(herdr.prompts.filter(p => p.text.includes(runAttemptId))).toHaveLength(1);
    expect(herdr.prompts.filter(p => p.text.includes(q1AttemptId))).toHaveLength(1);
    expect(herdr.prompts.filter(p => p.text.includes(q2AttemptId))).toHaveLength(0);
    // Watcher logged at most one error per distinct disconnect error message.
    const watcherLines = stderr.split("\n").filter(l => l.includes("herdr watcher:"));
    expect(watcherLines.length).toBeLessThanOrEqual(2);
  }, 45000);
});
