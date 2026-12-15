import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import type { HerdrAgent, ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { codexConfiguredMcpServers, workerContextArgs } from "../server/roleDefaults.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";

const registries: Registry[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("worker startup trimming and reused pane session reset (Items 4 & 5)", () => {
  it("builds trimmed Claude and Codex worker flags without breaking missing config.toml", () => {
    const dir = mkdtempSync(join(tmpdir(), "am-trim-"));
    dirs.push(dir);
    const cfg = join(dir, "config.toml");
    writeFileSync(
      cfg,
      `
model = "gpt-6.3-astra"
[mcp_servers.node_repl]
command = "node_repl"
[mcp_servers.synthetic] # local tool
command = "synthetic"
[mcp_servers.node_repl.env]
FOO = "bar"
[mcp_servers."extra-mcp"] # trailing comment
command = "extra"
`,
    );
    expect(codexConfiguredMcpServers(cfg)).toEqual(["node_repl", "synthetic", "extra-mcp"]);
    expect(codexConfiguredMcpServers(join(dir, "missing.toml"))).toEqual([]);

    const claudeArgs = workerContextArgs("claude", true, cfg);
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).toContain("--tools");
    const settingsIdx = claudeArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const parsedSettings = JSON.parse(claudeArgs[settingsIdx + 1]!);
    expect(parsedSettings.outputStyle).toBe("default");
    expect(parsedSettings.enabledPlugins["bio-research@synced"]).toBe(false);

    const codexArgs = workerContextArgs("codex", true, cfg);
    expect(codexArgs).toContain("features.plugins=false");
    expect(codexArgs).toContain("features.memories=false");
    expect(codexArgs).toContain("features.apps=false");
    expect(codexArgs).toContain("mcp_servers.node_repl.enabled=false");
    expect(codexArgs).toContain("mcp_servers.extra-mcp.enabled=false");
    expect(codexArgs).toEqual(expect.arrayContaining(["--disable", "pets", "--disable", "goals"]));

    const codexNoCfg = workerContextArgs("codex", true, join(dir, "missing.toml"));
    expect(codexNoCfg.some((a) => a.includes("mcp_servers."))).toBe(false);
  });

  it("starts trimmed workers and clears warm reused Claude/Codex panes with /clear while preserving idle-reuse guards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-cfg-"));
    dirs.push(dir);
    const cfg = join(dir, "config.toml");
    writeFileSync(cfg, '[mcp_servers.node_repl]\ncommand = "node_repl"\n');

    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Work", "", "user", false, now);
    let snap: Snapshot = {
      generatedAt: now, agents: [], health: [], workstreams: [workstream],
      usage: [{ provider: "claude", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] }],
    };

    const occupants = new Map<string, HerdrAgent>();
    let screen = "──────\n❯\n──────\n? for shortcuts";
    const sentTexts: { pane: string; text: string }[] = [];
    const sentKeys: { pane: string; keys: string[] }[] = [];
    const prompts: { pane: string; text: string }[] = [];
    const starts: { pane: string; kind: string; args: string[] }[] = [];
    const getAgent = vi.fn(async (pane: string) => occupants.get(pane) ?? null);
    let sessionSeq = 0;

    const refresh = async () => {
      const views = [...occupants.values()].map(herdrAgentToView);
      const rows = reg.reconcile(views, ++now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: applyRegistry(finalized.views, finalized.rows, reg) };
      reg.recordStatuses(snap.agents, now);
    };

    const runtime = createDispatchRuntime({
      registry: reg, cap: 1, bindAttempts: 1, bindDelayMs: 0,
      trimWorkerContext: true, codexConfigPath: cfg,
      getSnapshot: () => snap, refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      readDiffStat: async () => " server/main.ts | 1 +", now: () => now,
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
        listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
        listPanes: async () => [{ pane_id: "p1", tab_id: "workers", agent: occupants.get("p1")?.agent ?? null }],
        createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
        getPane: async (pane) => {
          const ag = occupants.get(pane);
          return { pane_id: pane, terminal_id: "t1", workspace_id: "w", tab_id: "workers", focused: false, agent: ag?.agent ?? null, agent_status: ag?.agent_status ?? "idle", agent_session: ag?.agent_session ?? null };
        },
        getAgent,
        getPaneProcessInfo: async (pane) => {
          const ag = occupants.get(pane);
          return ag?.agent ? { pane_id: pane, foreground_processes: [{ pid: 10, name: ag.agent, argv: [ag.agent] }] } : { pane_id: pane, foreground_processes: [] };
        },
        startAgent: async (pane, name, kind, args) => {
          starts.push({ pane, kind, args: [...args] });
          occupants.set(pane, {
            pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind, agent_status: "idle",
            focused: false, interactive_ready: true, launch_pending: false, name, agent_session: { value: `sess-${++sessionSeq}` },
          });
        },
        waitForAgentReady: async (pane) => occupants.get(pane)!,
        resetPaneToShell: async (pane: string, opts?: ResetPaneOptions) => {
          await opts?.onExitAttempt?.();
          occupants.delete(pane);
        },
        sendPaneText: async (pane, text) => {
          sentTexts.push({ pane, text });
          if (text === "/clear" && occupants.has(pane)) {
            occupants.get(pane)!.agent_session = { value: `sess-${++sessionSeq}` };
          }
        },
        sendPaneKeys: async (pane, keys) => {
          sentKeys.push({ pane, keys });
        },
        promptAgent: async (pane, text) => {
          prompts.push({ pane, text });
          if (occupants.has(pane)) occupants.get(pane)!.agent_status = "working";
        },
        readAgent: async () => "⏺ Completed step 1.",
        readWorkerScreen: async () => screen,
      },
    });

    const actor = { ...herdrAgentToView({ pane_id: "coord", workspace_id: "w", tab_id: "main", agent: "claude", agent_status: "idle", focused: true }), id: "coord" };
    // 1. Fresh launch passes trimmed Claude args
    const first = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w1", brief: "Brief 1", kind: "claude" },
    });
    expect(first).toMatchObject({ decision: "new-slot", pane: "p1" });
    expect(starts[0]!.args).toContain("--strict-mcp-config");
    expect(starts[0]!.args).toContain("--tools");
    await refresh(); // observes "working" status after promptAgent

    now += 10;
    occupants.get("p1")!.agent_status = "idle";
    await refresh();
    await runtime.onWorkerTurnEvents(snap, ws.id, [{ agentId: (first as { agent: string }).agent, ref: "p1", kind: "finished", status: "idle", label: "w1", idea: idea.id }], now);

    // 2. Unsent draft (both snapshot-time queueing and point-of-action rejection) must NOT send /clear
    screen = "──────\n❯ draft text\n──────\n? for shortcuts";
    const queuedDraft = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w1", followUp: "w1", brief: "Brief 2" },
    });
    expect(queuedDraft).toMatchObject({ queued: true });
    expect(sentTexts).toHaveLength(0);
    // Cancel the queued job and test point-of-action draft typed after snapshot
    runtime.cancelQueuedDispatch(ws.id, (queuedDraft as { id: string }).id);
    screen = "──────\n❯\n──────\n? for shortcuts";
    getAgent.mockImplementationOnce(async (pane: string) => {
      screen = "──────\n❯ late draft\n──────\n? for shortcuts";
      return occupants.get(pane) ?? null;
    });
    const queuedLate = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w1", followUp: "w1", brief: "Brief 2" },
    });
    expect(queuedLate).toMatchObject({ queued: true, reason: expect.stringContaining("unsent text") });
    expect(sentTexts).toHaveLength(0);
    runtime.cancelQueuedDispatch(ws.id, (queuedLate as { id: string }).id);

    // 3. Unread message must queue/refuse BEFORE /clear is sent
    screen = "──────\n❯\n──────\n? for shortcuts";
    const curId = reg.liveByPane("p1")!.id;
    const msg = reg.logMessage({ from_agent_id: null, to_agent_id: curId, text: "unread", sent_at: now, via: "am", outcome: "queued", error: null });
    const queuedUnread = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w1", followUp: "w1", brief: "Brief 2" },
    });
    expect(queuedUnread).toMatchObject({ queued: true });
    expect(sentTexts).toHaveLength(0);
    // Clear unread message & drop queued item from test 3 so test 4 dispatches directly
    reg.markRead([msg.id], now);
    for (const q of runtime.queuedDispatches(ws.id)) runtime.cancelQueuedDispatch(ws.id, q.id);

    // 4. Clean idle pane -> reuse-chat clears session with /clear + enter, binds new session, and passes handoff
    const second = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w1", followUp: "w1", brief: "Brief 2" },
    });
    expect(second).toMatchObject({ decision: "reuse-chat", pane: "p1" });
    expect(sentTexts).toEqual([{ pane: "p1", text: "/clear" }]);
    expect(sentKeys).toEqual([{ pane: "p1", keys: ["enter"] }]);
    expect(prompts.at(-1)?.text).toContain("Brief 2");
    expect(prompts.at(-1)?.text).toContain("Completed step 1.");
    expect(starts).toHaveLength(1);
  });

  it("holds brief when /clear fails to rotate, rechecks pre-prompt pane safety, preserves post-restart handoff & timestamps, and forwards closeWorkerRun", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const closeRunCalls: Array<{ agentId: string; endKind: string; endedAt?: number }> = [];
    (reg as unknown as { closeWorkerRun: (id: string, kind: "finished" | "blocked" | "stopped", at?: number) => boolean }).closeWorkerRun = (
      agentId,
      endKind,
      endedAt,
    ) => {
      closeRunCalls.push({ agentId, endKind, endedAt });
      return true;
    };

    let now = 1000;
    const ws = reg.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Work", "", "user", false, now);
    const occupants = new Map<string, HerdrAgent>();
    let snap: Snapshot = {
      generatedAt: now, agents: [], health: [], workstreams: [workstream],
      usage: [{ provider: "claude", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] }],
    };

    const refresh = async () => {
      now += 10;
      const views = [...occupants.values()].map(herdrAgentToView);
      const rows = reg.reconcile(views, now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: applyRegistry(finalized.views, finalized.rows, reg) };
      reg.recordStatuses(snap.agents, now);
    };

    // Seed an existing live Claude worker BEFORE manager restart (summariesByAgent cache is empty)
    occupants.set("p1", {
      pane_id: "p1", workspace_id: "w", tab_id: "workers", agent: "claude", agent_status: "idle",
      focused: false, interactive_ready: true, launch_pending: false, name: "w1", agent_session: { value: "sess-init" },
    });
    await refresh();
    const initialId = reg.liveByPane("p1")!.id;
    reg.markDispatched(initialId, ws.id, "prev-task-label", "Previous task", now);
    reg.setAgentIdea(initialId, idea.id, "coord", now, "prev-task-label");

    let ignoreClear = true;
    let screen = "──────\n❯\n──────\n? for shortcuts";
    let injectLateDraftOnRefresh = false;
    let sessionSeq = 0;
    const prompts: string[] = [];

    const runtime = createDispatchRuntime({
      registry: reg, cap: 1, bindAttempts: 2, bindDelayMs: 0,
      getSnapshot: () => snap, refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      readDiffStat: async () => " server/foo.ts | 2 +-", now: () => now,
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
        listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
        listPanes: async () => [{ pane_id: "p1", tab_id: "workers", agent: "claude" }],
        createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
        getPane: async (pane) => {
          const ag = occupants.get(pane)!;
          return { pane_id: pane, terminal_id: "t1", workspace_id: "w", tab_id: "workers", focused: false, agent: ag.agent, agent_status: ag.agent_status, agent_session: ag.agent_session };
        },
        getAgent: async (pane) => occupants.get(pane) ?? null,
        getPaneProcessInfo: async () => ({ pane_id: "p1", foreground_processes: [{ pid: 1, name: "claude", argv: ["claude"] }] }),
        startAgent: vi.fn(),
        promptAgent: async (_pane, text) => {
          prompts.push(text);
          occupants.get("p1")!.agent_status = "working";
        },
        readAgent: async () => "● Replied with real final output.",
        readWorkerScreen: async () => screen,
        sendPaneText: async (pane, text) => {
          if (text === "/clear" && !ignoreClear) {
            occupants.get(pane)!.agent_session = { value: `sess-rot-${++sessionSeq}` };
            if (injectLateDraftOnRefresh) {
              injectLateDraftOnRefresh = false;
              screen = "──────\n❯ typed mid clear\n──────\n? for shortcuts";
            }
          }
        },
        sendPaneKeys: async () => {},
      },
    });

    const actor = { ...herdrAgentToView({ pane_id: "coord", workspace_id: "w", tab_id: "main", agent: "claude", agent_status: "idle", focused: true }), id: "coord" };

    // 1. Worker ignores /clear (session stays sess-init) -> fails closed, no prompt sent
    await expect(
      runtime.dispatchFromAction({
        actor, workstream, nodeId: idea.id,
        request: { idea: idea.id, label: "new-label", followUp: "prev-task-label", brief: "Follow up brief" },
      }),
    ).rejects.toThrow(/did not confirm session reset/);
    expect(prompts).toHaveLength(0);

    // Clear failed_occupied reservation so we can test pre-prompt recheck & queueing
    runtime.coordinator.release(ws.id, "p1");
    ignoreClear = false;
    injectLateDraftOnRefresh = true;

    // 2. Session rotates, BUT draft appears during reset -> pre-prompt verifyOccupant catches draft before prompt and queues brief
    const queuedMidClear = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "new-label", followUp: "prev-task-label", brief: "Follow up brief" },
    });
    expect(queuedMidClear).toMatchObject({ queued: true });
    expect(prompts).toHaveLength(0);
    expect(closeRunCalls.some((c) => c.agentId === initialId && c.endKind === "finished")).toBe(true);

    // Clean the queued item, clear screen, verify rotated follow-up sends prior reply + prev-task-label + post-bind reservation timestamp
    runtime.cancelQueuedDispatch(ws.id, (queuedMidClear as { id: string }).id);
    screen = "──────\n❯\n──────\n? for shortcuts";
    // Restore previous summary on live worker reply before final follow-up
    const prevRotId = reg.liveByPane("p1")!.id;
    const delivered = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "final-label", followUp: { target: prevRotId, label: "prev-task-label" }, brief: "Final brief" },
    });
    expect(delivered).toMatchObject({ decision: "reuse-chat", pane: "p1" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Replied with real final output.");
    expect(prompts[0]).toContain("prev-task-label");
    expect(prompts[0]).not.toContain("no final summary recorded");

    // Reservation reservedAt must be >= last refresh idle timestamp (not pre-clear ctx.now), keeping slot busy until worker works
    const res = runtime.coordinator.reservations(ws.id).find((r) => r.pane === "p1")!;
    expect(res.reservedAt).toBeGreaterThanOrEqual(now);
    const reconciledBeforeWork = runtime.coordinator.reconcile(ws.id, [
      { pane: "p1", state: "idle", idleSince: now - 1, kind: "claude", model: null, dispatchStarted: true },
    ]);
    expect(reconciledBeforeWork[0]!.state).toBe("working");
  });

  it("sanitizes Antigravity restart args (strips --conversation & executable) and waits for delayed replacement registration", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Work", "", "user", false, now);
    const occupants = new Map<string, HerdrAgent>();
    let snap: Snapshot = {
      generatedAt: now, agents: [], health: [], workstreams: [workstream],
      usage: [{ provider: "agy", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] }],
    };

    let registerDelay = 0;
    let pendingNewOccupant: { pane: string; agent: HerdrAgent } | null = null;
    let restartedSeq = 0;
    const starts: string[][] = [];
    const prompts: string[] = [];

    const refresh = async () => {
      now += 10;
      if (registerDelay > 0) {
        registerDelay--;
      } else if (pendingNewOccupant) {
        occupants.set(pendingNewOccupant.pane, pendingNewOccupant.agent);
        pendingNewOccupant = null;
      }
      const views = [...occupants.values()].map(herdrAgentToView);
      const rows = reg.reconcile(views, now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: applyRegistry(finalized.views, finalized.rows, reg) };
      reg.recordStatuses(snap.agents, now);
    };

    occupants.set("p1", {
      pane_id: "p1", workspace_id: "w", tab_id: "workers", agent: "agy", agent_status: "idle",
      focused: false, interactive_ready: true, launch_pending: false, name: "agy-1",
      agent_session: { value: "agy-old" },
    });
    await refresh();
    const oldId = reg.liveByPane("p1")!.id;
    reg.markDispatched(oldId, ws.id, "agy-w1", "Task 1", now);
    reg.saveWorkerProfile(oldId, ["--model", "gemini-2.5-pro", "--mode", "accept-edits"]);

    let failRebind = false;
    const runtime = createDispatchRuntime({
      registry: reg, cap: 1, bindAttempts: 2, bindDelayMs: 0, trimWorkerContext: true,
      getSnapshot: () => snap, refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(), now: () => now,
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
        listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
        listPanes: async () => [{ pane_id: "p1", tab_id: "workers", agent: occupants.get("p1")?.agent ?? null }],
        createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
        getPane: async (pane) => {
          const ag = occupants.get(pane);
          return { pane_id: pane, terminal_id: "t1", workspace_id: "w", tab_id: "workers", focused: false, agent: ag?.agent ?? null, agent_status: ag?.agent_status ?? "idle", agent_session: ag?.agent_session ?? null };
        },
        getAgent: async (pane) => occupants.get(pane) ?? null,
        getPaneProcessInfo: async (pane) => {
          const ag = occupants.get(pane);
          return ag ? { pane_id: pane, foreground_processes: [{ pid: 9, name: "agy", argv: ["/usr/local/bin/agy", "--conversation", "OLD", "--model", "gemini-2.5-pro", "--mode", "accept-edits"] }] } : { pane_id: pane, foreground_processes: [] };
        },
        resetPaneToShell: async (pane) => {
          occupants.delete(pane);
        },
        startAgent: async (pane, name, kind, args) => {
          starts.push([...args]);
          if (failRebind) {
            occupants.delete(pane);
            return;
          }
          registerDelay = 2; // Lagging snapshot: replacement appears after 2 refreshes, NOT on first refresh
          const seq = ++restartedSeq;
          pendingNewOccupant = {
            pane,
            agent: {
              pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind, agent_status: "idle",
              focused: false, interactive_ready: true, launch_pending: false, name, agent_session: { value: `agy-new-${seq}` },
            },
          };
        },
        waitForAgentReady: async (pane) =>
          pendingNewOccupant?.pane === pane
            ? pendingNewOccupant.agent
            : (occupants.get(pane) ?? { pane_id: pane, workspace_id: "w", tab_id: "workers", agent: "agy", agent_status: "idle", focused: false }),
        promptAgent: async (_pane, text) => {
          prompts.push(text);
        },
        readAgent: async () => "Done previous task.",
        readWorkerScreen: async () => "❯\n",
        sendPaneText: vi.fn(),
        sendPaneKeys: vi.fn(),
      },
    });

    const actor = { ...herdrAgentToView({ pane_id: "coord", workspace_id: "w", tab_id: "main", agent: "claude", agent_status: "idle", focused: true }), id: "coord" };
    const out = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "agy-w1", followUp: oldId, brief: "Brief 2" },
    });
    expect(out).toMatchObject({ decision: "reuse-chat", pane: "p1" });
    expect((out as { agent: string }).agent).not.toBe(oldId);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toEqual(["--model", "gemini-2.5-pro", "--mode", "accept-edits"]);
    expect(starts[0]).not.toContain("--conversation");
    expect(starts[0]).not.toContain("/usr/local/bin/agy");
    expect(prompts).toHaveLength(1);

    // If replacement never binds on next agy reset, must throw dispatch_bind_failed and never assign old ID or send brief
    const curId = reg.liveByPane("p1")!.id;
    failRebind = true;
    now += 10;
    await refresh();
    runtime.coordinator.release(ws.id, "p1");
    await expect(
      runtime.dispatchFromAction({
        actor, workstream, nodeId: idea.id,
        request: { idea: idea.id, label: "agy-w1", followUp: curId, brief: "Brief 3" },
      }),
    ).rejects.toThrow(/could not verify rotated worker session/);
    expect(prompts).toHaveLength(1);
  });
});
