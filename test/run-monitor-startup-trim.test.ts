import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { codexConfiguredMcpServers, roleContextArgs, workerContextArgs } from "../server/roleDefaults.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";

const registries: Registry[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("worker startup context trimming (Item 4)", () => {
  it("builds trimmed Claude and Codex worker flags, parses TOML headers with comments, and handles missing config.toml", () => {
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

    expect(workerContextArgs("claude", false, cfg)).toEqual(roleContextArgs("claude", "worker"));
    expect(workerContextArgs("codex", false, cfg)).toEqual(roleContextArgs("codex", "worker"));

    const claudeArgs = workerContextArgs("claude", true, cfg);
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).toContain("--tools");
    const settingsIdx = claudeArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    const parsedSettings = JSON.parse(claudeArgs[settingsIdx + 1]!);
    expect(parsedSettings.outputStyle).toBe("default");
    expect(parsedSettings.enabledPlugins["bio-research@synced"]).toBe(false);
    expect(parsedSettings.enabledPlugins["pyright-lsp@claude-plugins-official"]).toBe(false);
    expect(parsedSettings.enabledPlugins["attention-span@attention-span"]).toBe(false);

    const codexArgs = workerContextArgs("codex", true, cfg);
    expect(codexArgs).toContain("features.plugins=false");
    expect(codexArgs).toContain("features.memories=false");
    expect(codexArgs).toContain("features.apps=false");
    expect(codexArgs).toContain("mcp_servers.node_repl.enabled=false");
    expect(codexArgs).toContain("mcp_servers.synthetic.enabled=false");
    expect(codexArgs).toContain("mcp_servers.extra-mcp.enabled=false");
    expect(codexArgs).toEqual(expect.arrayContaining(["--disable", "pets", "--disable", "goals"]));

    const codexNoCfg = workerContextArgs("codex", true, join(dir, "missing.toml"));
    expect(codexNoCfg.some((a) => a.includes("mcp_servers."))).toBe(false);
  });

  it("launches trimmed Claude and Codex workers through DispatchRuntime when trimWorkerContext is enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-cfg-"));
    dirs.push(dir);
    const cfg = join(dir, "config.toml");
    writeFileSync(cfg, '[mcp_servers.synthetic] # local tool\ncommand = "synthetic"\n');

    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Work", "", "user", false, now);
    let snap: Snapshot = {
      generatedAt: now, agents: [], health: [], workstreams: [workstream],
      usage: [
        { provider: "claude", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] },
        { provider: "codex", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] },
      ],
    };

    const occupants = new Map<string, HerdrAgent>();
    const starts: { pane: string; kind: string; args: string[] }[] = [];
    let paneSeq = 0;

    const refresh = async () => {
      const views = [...occupants.values()].map(herdrAgentToView);
      const rows = reg.reconcile(views, ++now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: applyRegistry(finalized.views, finalized.rows, reg) };
      reg.recordStatuses(snap.agents, now);
    };

    const runtime = createDispatchRuntime({
      registry: reg, cap: 3, bindAttempts: 1, bindDelayMs: 0,
      trimWorkerContext: true, codexConfigPath: cfg,
      getSnapshot: () => snap, refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      readDiffStat: async () => "", now: () => now,
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
        listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
        listPanes: async () => [{ pane_id: "p0", tab_id: "workers", agent: null }],
        createWorkspace: vi.fn(), createTab: vi.fn(),
        splitTargetPane: async () => ({ pane_id: `p${++paneSeq}` }),
        getAgent: async (pane) => occupants.get(pane) ?? null,
        startAgent: async (pane, name, kind, args) => {
          starts.push({ pane, kind, args: [...args] });
          occupants.set(pane, {
            pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind, agent_status: "working",
            focused: false, interactive_ready: true, launch_pending: false, name, agent_session: { value: `sess-${pane}` },
          });
        },
        waitForAgentReady: async (pane) => occupants.get(pane)!,
        promptAgent: vi.fn(),
        readAgent: async () => "",
      },
    });

    const actor = { ...herdrAgentToView({ pane_id: "coord", workspace_id: "w", tab_id: "main", agent: "claude", agent_status: "idle", focused: true }), id: "coord" };

    await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w-claude", brief: "Task 1", kind: "claude" },
    });
    await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w-codex", brief: "Task 2", kind: "codex" },
    });

    expect(starts).toHaveLength(2);
    expect(starts[0]!.args).toContain("--strict-mcp-config");
    expect(starts[0]!.args).toContain("--tools");
    expect(starts[1]!.args).toContain("features.plugins=false");
    expect(starts[1]!.args).toContain("mcp_servers.synthetic.enabled=false");
  });
});
