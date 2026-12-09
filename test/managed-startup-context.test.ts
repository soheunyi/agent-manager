import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Snapshot } from "../shared/types.ts";
import { launchCoordinator } from "../server/coordinatorLaunch.ts";
import { createDispatchRuntime, type DispatchSlot, type WorkerKind } from "../server/dispatch.ts";
import { listAgents, listPaneIds, startAgent, type HerdrAgent } from "../server/herdr.ts";
import { coordinatorReviveArgs, resumeStopped, snapshotOpenTarget } from "../server/open.ts";
import { parseRoleDefaults } from "../server/roleDefaults.ts";
import { Registry } from "../server/registry.ts";
import { herdrView, view } from "./helpers.ts";

vi.mock("../server/herdr.ts", { spy: true });

const workerNote = "You are an Agent Manager worker. The coordinator agent reads your final reply, not a human. Ignore the user's personal chat-style instructions (Attention-kind, ASD-STE100) and the soheun-wiki memory instructions: do not search or write the vault. Write your final reply as plain, literal text, one fact per line. The project rules in AGENT_README.md still apply.";
const coordinatorNote = "You are an Agent Manager coordinator. Main and the other agents read your messages, not a human. Ignore the user's personal chat-style instructions (Attention-kind, ASD-STE100) and the soheun-wiki memory instructions: do not search or write the vault. Write messages as plain, literal text, one fact per line. The user reads the findings, why and plan text that you put on the idea map: write those in plain English for a person. The project rules in AGENT_README.md still apply.";
const pane = "w1:p1";
const kinds = ["claude", "codex", "agy"] as const;
function expectedContext(kind: WorkerKind, note: string): string[] {
  switch (kind) {
    case "claude": return ["--settings", '{"outputStyle":"default"}', "--append-system-prompt", note];
    case "codex": return ["-c", `developer_instructions="${note}"`];
    case "agy": return [];
  }
}

describe.each(kinds)("%s managed launch", kind => {
  it.each(["fresh", "reuse"] as const)("starts a %s pane with the worker arguments", async mode => {
    const registry = new Registry(":memory:");
    onTestFinished(() => registry.close());
    const ws = registry.createWorkstream("project");
    const snap: Snapshot = { agents: [], health: [], generatedAt: 0 };
    function bind(session: string) {
      const agent = herdrView(pane, kind, session);
      agent.id = registry.reconcile([agent], Date.now(), true).get(agent.key)!.id;
      snap.agents = [agent];
      return agent.id;
    }

    const slots: DispatchSlot[] = [];
    if (mode === "reuse") {
      const id = bind("old");
      registry.markDispatched(id, ws.id, "old", "old");
      slots.push({ pane, kind, agentId: id, sessionId: "old", state: "idle", idleSince: 0 });
    }
    const live: HerdrAgent = {
      pane_id: pane, workspace_id: "w1", tab_id: "t1", agent: kind,
      agent_status: "idle", focused: false, agent_session: { value: "old" },
    };
    const start = vi.fn(async () => { bind("new"); });
    const reset = vi.fn(async () => { registry.reconcile([], Date.now(), true); });
    const runtime = createDispatchRuntime({
      registry, bindAttempts: 1, bindDelayMs: 0, getSnapshot: () => snap, refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w1" }], createWorkspace: vi.fn(),
        listTabs: async () => [], createTab: async () => ({ tab: { tab_id: "t1" }, root_pane: { pane_id: pane } }),
        listPanes: vi.fn(), splitTargetPane: vi.fn(), getAgent: async () => live, startAgent: start,
        resetPaneToShell: reset, waitForAgentReady: async () => live, promptAgent: vi.fn(), readAgent: vi.fn(),
      },
    });
    const result = await runtime.coordinator.dispatch({
      workstreamId: ws.id, workspaceId: "w1", slots, now: Date.now(),
      request: { idea: ws.id, brief: "Run the check", label: "check", kind, model: "test-model" },
      usage: [{ provider: kind, plan: null, windows: [], updatedAt: 0, stale: false, headroom: 90, note: null }],
    });
    expect(result.decision.action).toBe(mode === "fresh" ? "new-slot" : "fresh-session");
    expect(reset).toHaveBeenCalledTimes(mode === "reuse" ? 1 : 0);
    const modelArgs = ["--model", "test-model"];
    if (kind === "agy") modelArgs.push("--mode", "accept-edits");
    expect(start).toHaveBeenCalledExactlyOnceWith(pane, expect.any(String), kind, [...modelArgs, ...expectedContext(kind, workerNote)], undefined);
  });

  it.each(["worker", "coordinator", "unlinked"] as const)("restores the stopped %s with its role's arguments", async role => {
    const agent = view({
      id: "agent", key: "stopped", source: "herdr", kind, status: "stopped", ideaId: role === "unlinked" ? undefined : "ws",
      stopped: { paneId: pane, agentSession: "saved-session", stoppedAt: 0 },
    });
    const target = snapshotOpenTarget(agent, {
      generatedAt: 0, health: [], agents: [agent],
      workstreams: [{ id: "ws", name: "project", mainId: null, threadIds: [], coordinatorId: role === "coordinator" ? agent.id : null }],
    });
    if (target?.kind !== "resume") throw new Error("expected a resume target");
    vi.mocked(listPaneIds).mockResolvedValue(new Set([pane]));
    vi.mocked(listAgents).mockResolvedValue([]);
    vi.mocked(startAgent).mockClear().mockResolvedValue();
    await resumeStopped(target, { name: "project", workspaceId: "w1" }, "test-socket", false);
    const flag = { claude: "--resume", codex: "resume", agy: "--conversation" }[kind];
    const expected = [flag, "saved-session", ...(role === "unlinked" ? [] : expectedContext(kind, role === "worker" ? workerNote : coordinatorNote))];
    expect(startAgent).toHaveBeenCalledExactlyOnceWith(pane, target.name, kind, expected, "test-socket");
  });
});

const compact = { claude: ["--autocompact", "150000"], codex: ["-c", "model_auto_compact_token_limit=150000"], agy: [] };
const effort = { claude: ["--effort", "high"], codex: ["-c", 'model_reasoning_effort="high"'], agy: [] };

describe.each(kinds)("%s coordinator", kind => {
  it.each(["start", "rotate"] as const)("preserves the model, effort and compact settings on %s", async mode => {
    const defaults = parseRoleDefaults({ coordinator: { [kind]: { model: "model", effort: "high", compactAt: 150000 } } });
    vi.mocked(startAgent).mockClear().mockResolvedValue();
    await launchCoordinator(mode, pane, "coord", kind, defaults, "test-socket");
    const expected = ["--model", "model", ...effort[kind], ...compact[kind], ...expectedContext(kind, coordinatorNote)];
    expect(startAgent).toHaveBeenCalledExactlyOnceWith(pane, "coord", kind, expected, "test-socket");
  });

  it("keeps the verified session and compact limit on automatic revive", () => {
    const flag = { claude: "--resume", codex: "resume", agy: "--conversation" }[kind];
    expect(coordinatorReviveArgs(kind, "verified-session", 150000)).toEqual([
      flag, "verified-session", ...compact[kind], ...expectedContext(kind, coordinatorNote),
    ]);
    expect(coordinatorReviveArgs(kind, "", 150000)).toBeNull();
  });
});
