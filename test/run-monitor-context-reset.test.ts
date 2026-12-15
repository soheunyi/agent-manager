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
[mcp_servers.node_repl.env]
FOO = "bar"
[mcp_servers."extra-mcp"]
command = "extra"
`,
    );
    expect(codexConfiguredMcpServers(cfg)).toEqual(["node_repl", "extra-mcp"]);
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
});
