import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { CoordinatorRotationTracker, selectCoordinatorProvider } from "../server/coordinatorRotation.ts";
import { createCoordinatorRotationRuntime } from "../server/coordinatorRotationRuntime.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { Registry, applyRegistry } from "../server/registry.ts";
import { emptyRoleDefaults } from "../server/roleDefaults.ts";
import { RotationPanes } from "../server/rotationHandoff.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const now = 1_800_000_000_000;
const week = 7 * 24 * 60;
const source = "w7:p1";
const destination = "w7:p2";
const session = "00000000-0000-4000-8000-000000000001";
const worktree = "/repo";
const names = new Map([[session, "Original coordinator"]]);

function weekly(provider: ProviderUsage["provider"], remaining: number, minutes = week): ProviderUsage {
  return {
    provider, updatedAt: now, stale: false, headroom: remaining, plan: null, note: null,
    windows: [{ name: "weekly", usedPercent: 100 - remaining, resetsAt: now + minutes * 60_000, windowMinutes: week }],
  };
}
const broken = { ...weekly("codex", 60), authError: "sign-in required" };

const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
});

function harness() {
  const registry = new Registry(":memory:");
  registries.push(registry);
  const guard = new RotationPanes();
  const main = view({ source: "claude-app", key: "claude-app:main", projects: [worktree] });
  const old: HerdrAgent = {
    pane_id: source, workspace_id: "w7", tab_id: "w7:t1", focused: false, cwd: worktree,
    name: "coord-demo", agent: "codex", agent_status: "idle", terminal_title_stripped: "Original coordinator | repo",
    interactive_ready: true, launch_pending: false, agent_session: null,
  };
  const panes = new Map<string, HerdrAgent>([[source, old]]);
  const getAgent = async (pane: string) => panes.get(pane)?.agent ? panes.get(pane)! : null;
  const live = () => [...panes.values()].filter((p) => p.agent);
  const reconcile = () => {
    const raw = [main, ...live().map(herdrAgentToView)];
    const rows = registry.reconcile(raw, now, true, { codexNames: names });
    const final = finalizeKeys(raw, rows);
    return applyRegistry(final.views, final.rows);
  };
  const [desktop, previous] = reconcile();
  const ws = registry.createWorkstream("Demo", desktop!.id, now);
  registry.setCoordinator(ws.id, previous!.id);
  const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], usage: [broken, weekly("agy", 60)] };
  const refresh = async () => {
    snapshot.agents = reconcile();
    snapshot.workstreams = [{ id: ws.id, name: ws.name, mainId: desktop!.id, threadIds: [],
      coordinatorId: registry.getWorkstream(ws.id)!.coordinator_id }];
  };
  const split = vi.fn(async (pane: string, cwd: string | null, _env: Record<string, string>) => {
    expect(pane).toBe(source);
    panes.set(destination, { ...old, pane_id: destination, agent: null, name: null, cwd });
    return { pane_id: destination };
  });
  const start = vi.fn(async (pane: string, name: string, kind: string, args: string[]) => {
    for (const holder of panes.values()) {
      if (holder.name === name) throw new HerdrError("agent_name_taken", `candidates: pane_id=${holder.pane_id}`);
    }
    if (kind === "codex") expect(args).toContain(session);
    panes.set(pane, { ...old, pane_id: pane, agent: kind, name, terminal_title_stripped: kind === "codex" ? old.terminal_title_stripped : null,
      agent_session: kind === "codex" ? null : { value: "00000000-0000-4000-8000-000000000002" } });
  });
  const ready = vi.fn(async (_pane: string) => {});
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const runtime = createCoordinatorRotationRuntime({
    registry, getSnapshot: () => snapshot, refresh, rotationPanes: guard, rotationTracker: new CoordinatorRotationTracker(),
    roleDefaults: emptyRoleDefaults(), codexThreadNames: () => names, codexThreadLoaded: async () => false,
    isCoordinatorStarting: () => false, hasPendingNotice: () => false, isNoticeDelivering: () => false,
    alertMain: async () => {}, now: () => now, pause: async () => {},
    herdr: {
      listAgents: async () => live(), getAgent, startAgent: start, waitForShell: (launch) => launch(),
      waitForAgentReady: ready, promptAgent: prompt, foregroundPrograms: async (p) => [panes.get(p)?.agent ?? "zsh"],
      coordinatorPaneOps: {
        listWorkspaces: async () => [{ workspace_id: "w7", label: "Lab" }],
        listTabs: async () => [{ workspace_id: "w7", tab_id: "w7:t1", label: "coordinator" }],
        listPanes: async () => [...panes.values()], getAgent, foregroundPrograms: async () => ["zsh"],
        paneEnv: async () => ({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" }),
        splitTargetPane: split,
        createWorkspacePane: async () => { throw new Error("left original workspace"); },
        createTab: async () => { throw new Error("left original tab"); },
      },
      resetOptions: {
        getPane: async (p) => ({ ...panes.get(p)!, terminal_id: p }), getPaneProcessInfo: async (p) =>
          ({ pane_id: p, foreground_processes: [{ pid: 10, name: panes.get(p)?.agent ?? "zsh" }] }),
        sendPaneText: async () => {}, sendPaneKeys: async (p, keys) => {
          if (keys.includes("enter")) panes.set(p, { ...panes.get(p)!, agent: null, terminal_title_stripped: null });
        }, sleep: async () => {},
      },
    },
  });
  const rotate = async () => { await refresh(); return runtime.rotate(ws.id); };
  const coordinator = () => registry.get(registry.getWorkstream(ws.id)!.coordinator_id!);
  return { guard, rotate, prompt, ready, split, start, coordinator, panes };
}

it("blocks ordinary prompts to both panes through readiness and boot in the original workspace with the cleared override", async () => {
  const h = harness();
  const ordinary = vi.fn(async () => {});
  const blocked = async () => {
    for (const pane of [source, destination]) await expect(h.guard.send(pane, ordinary)).rejects.toThrow("handoff is in progress");
  };
  h.ready.mockImplementation(blocked);
  h.prompt.mockImplementation(async (pane, text) => {
    expect(h.coordinator()).toMatchObject({ pane_id: pane, kind: "agy" });
    expect(text).toContain("Session rotated");
    await blocked();
  });
  expect((await h.rotate()).pane).toBe(destination);
  expect(h.split).toHaveBeenCalledExactlyOnceWith(source, worktree, {});
  expect(h.prompt).toHaveBeenCalledTimes(1);
  expect(ordinary).not.toHaveBeenCalled();
  for (const pane of [source, destination]) await h.guard.send(pane, ordinary);
  expect(ordinary).toHaveBeenCalledTimes(2);
});

it.each(["start", "disconnected start", "readiness"])("finishes the verified launch once after a lost %s receipt", async (fault) => {
  const h = harness();
  if (fault !== "readiness") {
    const start = h.start.getMockImplementation()!;
    h.start.mockImplementation(async (...args) => {
      await start(...args);
      if (fault === "disconnected start") throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
      throw new HerdrError("timeout", "start receipt lost");
    });
  } else {
    h.ready.mockRejectedValueOnce(new HerdrError("timeout", "last readiness sample timed out"));
  }
  await h.rotate();
  expect(h.coordinator()).toMatchObject({ pane_id: destination, kind: "agy", title: "coord-demo-r1", ended_at: null });
  expect(h.prompt).toHaveBeenCalledExactlyOnceWith(destination, expect.stringContaining("Session rotated"));
  expect(h.start.mock.calls.map(([, name]) => name)).toEqual(["coord-demo", "coord-demo-r1"]);
});

it("restores the verified source session while both launch names remain held and the destination is still pending", async () => {
  const h = harness();
  const ordinary = vi.fn(async () => {});
  h.ready.mockImplementation(async (pane) => {
    if (pane === destination) {
      h.panes.get(pane)!.launch_pending = true;
      throw new HerdrError("timeout", "still launching");
    }
    for (const p of [source, destination]) await expect(h.guard.send(p, ordinary)).rejects.toThrow("handoff is in progress");
  });
  await expect(h.rotate()).rejects.toThrow(/resumed the previous codex session.*w7:p1.*coord-demo-r1 in w7:p2/);
  expect(h.coordinator()).toMatchObject({ kind: "codex", pane_id: source, agent_session: session, ended_at: null });
  expect(h.prompt).not.toHaveBeenCalled();
  for (const p of [source, destination]) await h.guard.send(p, ordinary);
  expect(ordinary).toHaveBeenCalledTimes(2);
});

it("resumes the source when Herdr retains the destination name after a failed start", async () => {
  const h = harness();
  const start = h.start.getMockImplementation()!;
  h.start.mockImplementation(async (...args) => {
    await start(...args);
    if (args[0] === destination) {
      h.panes.get(destination)!.agent = null;
      throw new HerdrError("launch_failed", "provider exited during startup");
    }
  });
  await expect(h.rotate()).rejects.toThrow(/launch_failed.*resumed the previous codex session/);
  expect(h.coordinator()).toMatchObject({ pane_id: source, agent_session: session, ended_at: null });
  expect(h.prompt).not.toHaveBeenCalled();
});

it("leaves a changed destination occupant untouched after readiness times out", async () => {
  const h = harness();
  h.ready.mockImplementationOnce(async () => {
    h.panes.get(destination)!.name = "different-agent";
    throw new HerdrError("timeout", "last readiness sample timed out");
  });
  await expect(h.rotate()).rejects.toThrow("resumed the previous codex session");
  expect(h.coordinator()).toMatchObject({ pane_id: source, agent_session: session, ended_at: null });
  expect(h.panes.get(destination)).toMatchObject({ name: "different-agent", agent: "agy" });
  expect(h.prompt).not.toHaveBeenCalled();
});

it("preserves a competing reservation on the destination and resumes the source without launching there", async () => {
  const h = harness();
  h.guard.begin(destination);
  await expect(h.rotate()).rejects.toThrow(/rotation or prompt is in progress.*resumed the previous/);
  expect(h.coordinator()).toMatchObject({ kind: "codex", pane_id: source, agent_session: session });
  expect(h.start.mock.calls.every(([p]) => p === source)).toBe(true);
  await expect(h.guard.send(destination, async () => {})).rejects.toThrow("handoff is in progress");
});

it("excludes a missing CLI when its unknown score beats a usable provider at 30%", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-provider-path-"));
  try {
    fs.writeFileSync(path.join(dir, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const usageDir = path.join(dir, ".config", "agent-manager", "usage");
    fs.mkdirSync(usageDir, { recursive: true });
    fs.writeFileSync(path.join(usageDir, "claude.json"), JSON.stringify({
      updatedAt: now,
      rate_limits: { seven_day: { used_percentage: 70, resets_at: (now + week * 60_000) / 1000 } },
    }));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PATH", dir);
    vi.resetModules();
    const { readUsage, AgyUsageCache } = await import("../server/usage.ts");
    const readings = readUsage(now);
    const claude = readings.find((u) => u.provider === "claude")!;
    expect(claude).toMatchObject({ headroom: 30 });
    const agy = readings.find((u) => u.provider === "agy")!;
    expect(agy).toMatchObject({ binaryMissing: true, headroom: null });
    expect(selectCoordinatorProvider({ currentKind: "codex", usage: [broken, agy, claude], now })?.targetKind).toBe("claude");
    expect(selectCoordinatorProvider({ currentKind: "agy", usage: [agy, claude], now })?.targetKind).toBe("agy");

    // Exercise the real /usage probe as well as the cold-cache snapshot.
    const cache = new AgyUsageCache();
    await cache.refreshIfDue(now);
    expect(cache.get(now)).toMatchObject({ binaryMissing: true, authError: null, note: expect.stringContaining("binary was not found") });
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("prefers 9% for seven days over 8% for one hour when both alternatives are under the floor", () => {
  const usage = [broken, weekly("agy", 8, 60), weekly("claude", 9)];
  const selection = selectCoordinatorProvider({ currentKind: "codex", usage, now })!;
  const score = (kind: string) => selection.candidates.find((c) => c.kind === kind)!.evaluation.score;
  expect(score("agy")).toBeGreaterThan(score("claude"));
  expect(selection.targetKind).toBe("claude");
});
