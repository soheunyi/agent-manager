import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { resumeArgs, snapshotOpenTarget, trimWorkerOpenTarget } from "../server/open.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import {
  codexProfileFlags,
  formatCodexMcpDisableOverride,
  isValidMcpServerKey,
  parseCodexMcpListJson,
  resolveWorkerContextArgs,
  roleContextArgs,
  workerContextArgs,
} from "../server/roleDefaults.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";
import { view } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const registries: Registry[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("worker startup context trimming", () => {
  it("builds provider-verified Claude and Codex worker flags, validates keys, and preserves tools", async () => {
    expect(isValidMcpServerKey("quoted.dot")).toBe(true);
    expect(isValidMcpServerKey("proj space")).toBe(true);
    expect(isValidMcpServerKey("bad\nkey")).toBe(false);
    expect(isValidMcpServerKey("")).toBe(false);

    expect(codexProfileFlags(["--model", "gpt-5", "-p", "work"])).toEqual(["-p", "work"]);
    expect(codexProfileFlags(["--profile=fast"])).toEqual(["-p", "fast"]);
    expect(codexProfileFlags(["-p", "--bad"])).toEqual([]);

    expect(
      parseCodexMcpListJson(
        JSON.stringify([
          { name: "alpha", enabled: true },
          { name: "disabled_one", enabled: false },
          { name: "bad\0key", enabled: true },
          { name: "proj space", enabled: true },
        ]),
      ),
    ).toEqual(["alpha", "proj space"]);
    expect(parseCodexMcpListJson("not json")).toEqual([]);
    expect(formatCodexMcpDisableOverride([])).toBeNull();
    expect(formatCodexMcpDisableOverride(["alpha", "proj space", "alpha"])).toBe(
      'mcp_servers={"alpha"={enabled=false},"proj space"={enabled=false}}',
    );

    expect(workerContextArgs("claude", false)).toEqual(roleContextArgs("claude", "worker"));
    expect(workerContextArgs("codex", false)).toEqual(roleContextArgs("codex", "worker"));

    // Claude trimming uses --strict-mcp-config and default outputStyle without guessed plugins or restricted --tools.
    const claudeArgs = workerContextArgs("claude", true);
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).not.toContain("--tools");
    const settingsIdx = claudeArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(claudeArgs[settingsIdx + 1]!)).toEqual({ outputStyle: "default" });

    // Codex trimming emits one -c mcp_servers={...} table when servers are provided and omits it when empty/failing.
    const codexArgs = workerContextArgs("codex", true, ["alpha", "quoted.dot", "proj space"]);
    expect(codexArgs).toContain("features.plugins=false");
    expect(codexArgs).toContain("features.memories=false");
    expect(codexArgs).toContain("features.apps=false");
    expect(codexArgs).toContain('mcp_servers={"alpha"={enabled=false},"quoted.dot"={enabled=false},"proj space"={enabled=false}}');
    expect(codexArgs.filter((a) => a.startsWith("mcp_servers="))).toHaveLength(1);
    expect(codexArgs).toEqual(expect.arrayContaining(["--disable", "pets", "--disable", "goals"]));

    const fallbackArgs = await resolveWorkerContextArgs("codex", {
      trim: true,
      discoverCodexMcp: async () => {
        throw new Error("codex failed");
      },
    });
    expect(fallbackArgs).toContain("features.plugins=false");
    expect(fallbackArgs.some((a) => a.includes("mcp_servers="))).toBe(false);
  });

  it("discovers effective servers via codex mcp list --json in an isolated trusted project and disables them cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-codex-probe-"));
    dirs.push(dir);
    const homeDir = join(dir, "home");
    const codexHome = join(homeDir, ".codex");
    const projDir = join(dir, "proj");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(projDir, ".codex"), { recursive: true });
    await execFileAsync("git", ["-C", projDir, "init", "-q"]);
    const realProj = realpathSync(projDir);

    writeFileSync(
      join(codexHome, "config.toml"),
      [
        'developer_instructions = """',
        "[mcp_servers.fake_in_note]",
        'command = "echo"',
        '"""',
        'mcp_servers = { inline_srv = { command = "echo" } }',
        `[projects.${JSON.stringify(realProj)}]`,
        'trust_level = "trusted"',
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(projDir, ".codex", "config.toml"),
      [
        '[mcp_servers."quoted.dot"]',
        'command = "echo"',
        '[mcp_servers."proj spaced.dot"]',
        'command = "echo"',
        "[mcp_servers.already_off]",
        'command = "echo"',
        "enabled = false",
        "",
      ].join("\n"),
    );

    const isolatedEnv = { ...process.env, HOME: homeDir, CODEX_HOME: codexHome };
    const args = await resolveWorkerContextArgs("codex", { trim: true, cwd: projDir, env: isolatedEnv });
    const mcpArg = args.find((a) => a.startsWith("mcp_servers="));
    expect(mcpArg).toBeDefined();
    expect(mcpArg).toContain('"inline_srv"={enabled=false}');
    expect(mcpArg).toContain('"quoted.dot"={enabled=false}');
    expect(mcpArg).toContain('"proj spaced.dot"={enabled=false}');
    expect(mcpArg).not.toContain("fake_in_note");
    expect(mcpArg).not.toContain("already_off");

    // Verify applying those exact flags to Codex disables every discovered server in that cwd.
    const { stdout } = await execFileAsync("codex", [...args, "mcp", "list", "--json"], {
      cwd: projDir,
      env: isolatedEnv,
      timeout: 5000,
    });
    const list = JSON.parse(stdout) as { name: string; enabled: boolean }[];
    expect(list.filter((s) => s.enabled)).toEqual([]);
  }, 15_000);

  it("applies trimmed worker context on dispatch and UI reopen while keeping coordinator/unlinked unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "am-dispatch-trim-"));
    dirs.push(dir);
    const seenDiscover: (string | null | undefined)[] = [];

    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Work", "", "user", false, now);
    const mainRaw = view({
      id: "main-1", key: "claude:main", source: "claude-app", kind: "claude", status: "idle",
      projects: [dir],
    });
    let snap: Snapshot = {
      generatedAt: now, agents: [mainRaw], health: [], workstreams: [{ ...workstream, mainId: mainRaw.id, threadIds: [mainRaw.id] }],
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
      snap = { ...snap, generatedAt: now, agents: [mainRaw, ...applyRegistry(finalized.views, finalized.rows, reg)] };
      reg.recordStatuses(snap.agents, now);
    };

    const runtime = createDispatchRuntime({
      registry: reg, cap: 3, bindAttempts: 1, bindDelayMs: 0,
      trimWorkerContext: true,
      discoverCodexMcp: async (opts) => {
        seenDiscover.push(opts.cwd);
        return ["synthetic", "proj space"];
      },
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
    expect(starts[0]!.args).not.toContain("--tools");
    expect(starts[1]!.args).toContain("features.plugins=false");
    expect(starts[1]!.args).toContain('mcp_servers={"synthetic"={enabled=false},"proj space"={enabled=false}}');
    expect(seenDiscover).toEqual([dir]);

    // UI reopen path trims stopped workers using target.cwd while keeping non-workers untouched.
    const stoppedWorker = view({
      id: "w-stopped", key: "codex:s1", source: "herdr", kind: "codex", status: "stopped",
      ideaId: idea.id, projects: [dir],
      stopped: { paneId: "w:p9", agentSession: "sess-p9", stoppedAt: now },
    });
    const uiSnap: Snapshot = {
      generatedAt: now, health: [], agents: [stoppedWorker], workstreams: [workstream],
      ideas: [{ id: idea.id, workstreamId: ws.id, parentId: null, name: idea.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
    };
    const baseTarget = snapshotOpenTarget(stoppedWorker, uiSnap)!;
    const trimmedTarget = await trimWorkerOpenTarget(baseTarget, "worker", {
      trim: true,
      discoverCodexMcp: async (opts) => {
        expect(opts.cwd).toBe(dir);
        return ["synthetic"];
      },
    });
    expect(trimmedTarget.kind).toBe("resume");
    if (trimmedTarget.kind === "resume") {
      expect(trimmedTarget.args?.slice(0, 2)).toEqual(resumeArgs("codex", "sess-p9"));
      expect(trimmedTarget.args).toContain('mcp_servers={"synthetic"={enabled=false}}');
    }
    const coordUnchanged = await trimWorkerOpenTarget(baseTarget, "coordinator", { trim: true });
    expect(coordUnchanged).toEqual(baseTarget);
  });
});
