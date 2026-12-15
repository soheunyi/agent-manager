import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { resumeArgs, snapshotOpenTarget, trimWorkerOpenTarget } from "../server/open.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { roleContextArgs, workerContextArgs } from "../server/roleDefaults.ts";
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

async function cliAvailable(cmd: string): Promise<boolean> {
  try {
    await execFileAsync(cmd, ["--version"], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

describe("worker startup context trimming", () => {
  it("builds static provider-verified Claude and Codex worker flags without MCP overrides or tool restrictions", () => {
    expect(workerContextArgs("claude", false)).toEqual(roleContextArgs("claude", "worker"));
    expect(workerContextArgs("codex", false)).toEqual(roleContextArgs("codex", "worker"));
    expect(workerContextArgs("agy", true)).toEqual([]);

    const claudeArgs = workerContextArgs("claude", true);
    expect(claudeArgs).toContain("--strict-mcp-config");
    expect(claudeArgs).not.toContain("--tools");
    const settingsIdx = claudeArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(claudeArgs[settingsIdx + 1]!)).toEqual({ outputStyle: "default" });

    const codexArgs = workerContextArgs("codex", true);
    expect(codexArgs).toContain("features.plugins=false");
    expect(codexArgs).toContain("features.memories=false");
    expect(codexArgs).toContain("features.apps=false");
    expect(codexArgs.some((a) => a.startsWith("mcp_servers="))).toBe(false);
    expect(codexArgs).toEqual(expect.arrayContaining(["--disable", "pets", "--disable", "goals"]));
  });

  it("gates real Codex/Claude CLI probes on availability in isolated settings", async () => {
    if (await cliAvailable("codex")) {
      const dir = mkdtempSync(join(tmpdir(), "am-codex-features-"));
      dirs.push(dir);
      const homeDir = join(dir, "home");
      const codexHome = join(homeDir, ".codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(
        join(codexHome, "config.toml"),
        "[features]\nplugins = true\nmemories = true\napps = true\npets = true\ngoals = true\n",
      );
      const isolatedEnv = { ...process.env, HOME: homeDir, CODEX_HOME: codexHome };
      const readFeatureStates = async (args: string[]) => {
        const { stdout } = await execFileAsync("codex", [...args, "features", "list"], { env: isolatedEnv, timeout: 5000 });
        const out: Record<string, string> = {};
        for (const line of stdout.split("\n")) {
          const cols = line.trim().split(/\s+/);
          if (cols[0] && ["plugins", "memories", "apps", "pets", "goals"].includes(cols[0])) {
            out[cols[0]] = cols[cols.length - 1]!;
          }
        }
        return out;
      };
      const before = await readFeatureStates([]);
      const after = await readFeatureStates(workerContextArgs("codex", true));
      expect(Object.values(before).every((s) => s === "true")).toBe(true);
      expect(after).toEqual({
        apps: "false",
        goals: "false",
        memories: "false",
        pets: "false",
        plugins: "false",
      });
    }

    if (await cliAvailable("claude")) {
      const { stdout } = await execFileAsync("claude", ["--help"], { timeout: 5000 });
      expect(stdout).toContain("--strict-mcp-config");
      expect(stdout).toContain("--settings");
    }
  }, 15_000);

  it("applies static trimmed worker args across fresh dispatch, cross-project restore, pane reuse, and UI open", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "am-trim-proj-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "am-trim-proj-b-"));
    dirs.push(dirA, dirB);

    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Work", "", "user", false, now);
    const mainRaw = view({
      id: "main-1", key: "claude:main", source: "claude-app", kind: "claude", status: "idle",
      projects: [dirB],
    });
    const prevStoppedClaude = view({
      id: "w-prev-claude", key: "claude:sess-prev", source: "herdr", kind: "claude", title: "old worker", status: "stopped",
      ideaId: idea.id, projects: [dirA],
      stopped: { paneId: "w:p9", agentSession: "sess-prev", stoppedAt: now - 500 },
    });
    const prevStoppedCodex = view({
      id: "w-prev-codex", key: "codex:sess-codex", source: "herdr", kind: "codex", title: "old codex", status: "stopped",
      ideaId: idea.id, projects: [dirA],
      stopped: { paneId: "w:p8", agentSession: "sess-codex", stoppedAt: now - 500 },
    });
    let snap: Snapshot = {
      generatedAt: now,
      agents: [mainRaw, prevStoppedClaude, prevStoppedCodex],
      health: [],
      workstreams: [{ ...workstream, mainId: mainRaw.id, threadIds: [mainRaw.id] }],
      usage: [
        { provider: "claude", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] },
        { provider: "codex", plan: null, headroom: 85, updatedAt: now, stale: false, note: null, windows: [] },
      ],
    };

    const occupants = new Map<string, HerdrAgent>();
    const starts: { pane: string; name: string; kind: string; args: string[] }[] = [];
    let paneSeq = 0;
    let sessSeq = 0;

    const refresh = async () => {
      const views = [...occupants.values()].map(herdrAgentToView);
      const rows = reg.reconcile(views, ++now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: [mainRaw, prevStoppedClaude, prevStoppedCodex, ...applyRegistry(finalized.views, finalized.rows, reg)] };
      reg.recordStatuses(snap.agents, now);
    };

    const runtime = createDispatchRuntime({
      registry: reg, cap: 2, bindAttempts: 1, bindDelayMs: 0,
      trimWorkerContext: true,
      getSnapshot: () => snap, refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      readDiffStat: async () => "", now: () => now,
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
        listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
        listPanes: async () => [
          ...(occupants.has("p0") ? [] : [{ pane_id: "p0", tab_id: "workers", agent: null }]),
          ...[...occupants.entries()].map(([pane_id, agent]) => ({ pane_id, tab_id: "workers", agent: agent.agent ?? null })),
        ],
        createWorkspace: vi.fn(), createTab: vi.fn(),
        splitTargetPane: async () => ({ pane_id: `p${++paneSeq}` }),
        getAgent: async (pane) => occupants.get(pane) ?? null,
        startAgent: async (pane, name, kind, args) => {
          starts.push({ pane, name, kind, args: [...args] });
          const rIdx = args.indexOf("--resume");
          occupants.set(pane, {
            pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind, agent_status: "working",
            focused: false, interactive_ready: true, launch_pending: false, name,
            agent_session: { value: rIdx >= 0 ? args[rIdx + 1]! : `sess-${pane}-${++sessSeq}` },
          });
        },
        waitForAgentReady: async (pane) => occupants.get(pane)!,
        readWorkerScreen: vi.fn(async () => "──────\n❯\n──────\n  ⏵⏵ auto mode on (shift+tab to cycle)"),
        readWorkerScreenAnsi: vi.fn(async () => "──────\n❯\n──────\n  ⏵⏵ auto mode on (shift+tab to cycle)"),
        resetPaneToShell: vi.fn(async (pane, opts) => {
          await opts?.onExitAttempt?.();
          occupants.delete(pane);
        }),
        promptAgent: vi.fn(),
        readAgent: async () => "",
      },
    });

    const actor = { ...herdrAgentToView({ pane_id: "coord", workspace_id: "w", tab_id: "main", agent: "claude", agent_status: "idle", focused: true }), id: "coord" };

    // 1. Fresh Codex dispatch on p0 gets static feature trimming without MCP overrides.
    await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w-codex", brief: "Task 1", kind: "codex" },
    });
    expect(starts[0]!.args).toEqual(expect.arrayContaining(["features.plugins=false", "features.memories=false", "features.apps=false", "--disable", "pets", "--disable", "goals"]));
    expect(starts[0]!.args.some((a) => a.startsWith("mcp_servers="))).toBe(false);

    // 2. Cross-project restore of stopped Claude worker (projA -> workstream projB) on p1 applies --strict-mcp-config.
    const restoreRes = await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: {
        idea: idea.id, label: "w-claude-restore", brief: "Resume task", kind: "claude",
        restore: { agentId: prevStoppedClaude.id, kind: "claude", sessionId: "sess-prev" },
      },
    });
    expect(restoreRes).toMatchObject({ pane: "p1", decision: "new-slot" });
    expect(starts).toHaveLength(2);
    expect(starts[1]!.args).toEqual(expect.arrayContaining(["--resume", "sess-prev", "--strict-mcp-config"]));
    expect(starts[1]!.args).not.toContain("--tools");

    // 3. With cap=2 reached and p0/p1 idle, a new task reuses an idle pane via startAgent and preserves static trimming.
    occupants.set("p0", { ...occupants.get("p0")!, agent_status: "idle" });
    occupants.set("p1", { ...occupants.get("p1")!, agent_status: "idle" });
    now += 600_000;
    await refresh();
    await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "w-reused", brief: "Reused pane task", kind: "codex" },
    });
    expect(starts).toHaveLength(3);
    expect(["p0", "p1"]).toContain(starts[2]!.pane);
    expect(starts[2]!.args).toContain("features.plugins=false");
    expect(starts[2]!.args.some((a) => a.startsWith("mcp_servers="))).toBe(false);

    // 3. UI reopen trims stopped Codex and Claude workers across projects while leaving coordinator/main untouched.
    const uiSnap: Snapshot = {
      generatedAt: now, health: [], agents: [prevStoppedCodex, prevStoppedClaude], workstreams: [workstream],
      ideas: [{ id: idea.id, workstreamId: ws.id, parentId: null, name: idea.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
    };
    const codexTarget = trimWorkerOpenTarget(snapshotOpenTarget(prevStoppedCodex, uiSnap)!, "worker", true);
    expect(codexTarget.kind).toBe("resume");
    if (codexTarget.kind === "resume") {
      expect(codexTarget.args?.slice(0, 2)).toEqual(resumeArgs("codex", "sess-codex"));
      expect(codexTarget.args).toContain("features.plugins=false");
      expect(codexTarget.args?.some((a) => a.startsWith("mcp_servers="))).toBe(false);
    }
    const baseClaudeTarget = snapshotOpenTarget(prevStoppedClaude, uiSnap)!;
    const claudeTarget = trimWorkerOpenTarget(baseClaudeTarget, "worker", true);
    if (claudeTarget.kind === "resume") {
      expect(claudeTarget.args).toContain("--strict-mcp-config");
    }
    expect(trimWorkerOpenTarget(baseClaudeTarget, "coordinator", true)).toEqual(baseClaudeTarget);
  });
});
