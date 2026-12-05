// Role defaults (config/worker-defaults.json): default model and effort per role and provider.
// Executors get them through dispatch; orchestrators get them when the server starts one.

import { describe, expect, it, vi } from "vitest";
import {
  decideDispatch,
  DispatchCoordinator,
  type DispatchExecutor,
  type ExecutorDefaults,
  type StartInPaneInput,
} from "../server/dispatch.ts";
import { HerdrError, roleAgentName, startInFreshShell } from "../server/herdr.ts";
import { orchestratorHerdrKind, effortArgs, loadRoleDefaults, orchestratorLaunchArgs, parseRoleDefaults } from "../server/roleDefaults.ts";
import type { ProviderUsage } from "../shared/types.ts";

const NOW = 1_800_000_000_000;

function usageOf(provider: ProviderUsage["provider"], headroom: number, authError: string | null = null): ProviderUsage {
  return {
    provider,
    plan: "pro",
    windows: [{ name: "five_hour", usedPercent: 100 - headroom, resetsAt: NOW + 3600_000, windowMinutes: 300 }],
    updatedAt: NOW - 10_000,
    stale: false,
    headroom,
    note: null,
    authError,
  };
}

const DEFAULTS: ExecutorDefaults = {
  light: {
    codex: { model: "gpt-6.2-sol", effort: "medium" },
    claude: { model: "sonnet", effort: "high" },
    agy: { model: "gemini-4-hydrogen-high" },
  },
  heavy: {
    codex: { model: "gpt-6.2-astra", effort: "high" },
    claude: { model: "opus", effort: "high" },
    agy: { model: "gemini-4-neon-high" },
  },
  heavyMinHeadroom: 30,
};

describe("role defaults file", () => {
  it("the repository file gives a model for every role, tier and provider", () => {
    const d = loadRoleDefaults(undefined, () => {
      throw new Error("the defaults file must load");
    });
    for (const map of [d.orchestrator, d.executor.light, d.executor.heavy]) {
      for (const kind of ["claude", "codex", "agy"] as const) expect(map[kind]?.model, kind).toBeTruthy();
    }
    expect(d.heavyMinHeadroom).toBeGreaterThanOrEqual(0);
  });

  it("drops unknown roles, kinds and non-string values", () => {
    expect(
      parseRoleDefaults({
        executor: { light: { codex: { model: "m", effort: 3 }, gemini: { model: "x" }, agy: "bad" }, medium: { claude: { model: "x" } } },
        reviewer: { claude: { model: "opus" } },
        heavyMinHeadroom: 250,
      }),
    ).toEqual({ orchestrator: {}, executor: { light: { codex: { model: "m" } }, heavy: {} }, heavyMinHeadroom: 100 });
    expect(parseRoleDefaults(null)).toEqual({ orchestrator: {}, executor: { light: {}, heavy: {} }, heavyMinHeadroom: 30 });
  });

  it("a missing file gives empty defaults and logs once", () => {
    const logs: string[] = [];
    expect(loadRoleDefaults("/nonexistent/worker-defaults.json", (m) => logs.push(m))).toEqual({
      orchestrator: {},
      executor: { light: {}, heavy: {} },
      heavyMinHeadroom: 30,
    });
    expect(logs).toHaveLength(1);
  });
});

describe("effort and orchestrator launch args", () => {
  it("makes legal launch names from display names including 705 TA", () => {
    expect(roleAgentName("orch", "705 TA")).toBe("orch-705-ta");
    expect(roleAgentName("adv", "ML Review")).toBe("adv-ml-review");
    for (const label of ["???", "한글", "CAPS & spaces!".repeat(8)]) {
      expect(roleAgentName("orch", label)).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
    }
  });

  it("launches the CLI provider for agy-cli and accepts the previous client spelling", () => {
    expect(orchestratorHerdrKind("agy-cli")).toBe("agy");
    expect(orchestratorHerdrKind("agy")).toBe("agy");
    expect(orchestratorHerdrKind("agy-app")).toBeNull();
  });

  it("retries an explicit shell-readiness refusal and never retries an ambiguous launch timeout", async () => {
    const launch = vi.fn().mockRejectedValueOnce(new HerdrError("agent_pane_busy", "starting shell")).mockResolvedValueOnce(undefined);
    await startInFreshShell(launch);
    expect(launch).toHaveBeenCalledTimes(2);
    const timeout = vi.fn().mockRejectedValue(new HerdrError("timeout", "launch status unknown"));
    await expect(startInFreshShell(timeout)).rejects.toThrow("timeout");
    expect(timeout).toHaveBeenCalledTimes(1);
  });

  it("maps effort to each CLI's flag; agy carries effort in its model name", () => {
    expect(effortArgs("codex", "high")).toEqual(["-c", 'model_reasoning_effort="high"']);
    expect(effortArgs("claude", "high")).toEqual(["--effort", "high"]);
    expect(effortArgs("agy", "high")).toEqual([]);
    expect(effortArgs("codex", undefined)).toEqual([]);
  });

  it("builds orchestrator args from the orchestrator defaults", () => {
    const d = parseRoleDefaults({ orchestrator: { codex: { model: "gpt-6.2-astra", effort: "high" }, agy: { model: "gemini-4-neon-xhigh" } } });
    expect(orchestratorLaunchArgs(d, "codex")).toEqual(["--model", "gpt-6.2-astra", "-c", 'model_reasoning_effort="high"']);
    expect(orchestratorLaunchArgs(d, "agy")).toEqual(["--model", "gemini-4-neon-xhigh"]);
    expect(orchestratorLaunchArgs(d, "claude")).toEqual([]);
  });
});

describe("dispatch with executor defaults", () => {
  const base = { slots: [], now: NOW, defaults: DEFAULTS };

  it("keeps choosing the provider by usage, and fills in that provider's default model", () => {
    const d = decideDispatch({
      ...base,
      request: { brief: "Build it", idea: "idea-1", label: "builder" },
      usage: [usageOf("codex", 72), usageOf("agy", 71), usageOf("claude", 42)],
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-sol", tier: "light" });
  });

  it("an asked model wins over the default", () => {
    const d = decideDispatch({
      ...base,
      request: { brief: "Design it", idea: "idea-1", label: "designer", kind: "claude", model: "opus" },
      usage: [usageOf("claude", 50), usageOf("codex", 90)],
    });
    expect(d).toMatchObject({ kind: "claude", model: "opus" });
  });

  it("a provider override uses the new provider's default model, not the asked one", () => {
    const d = decideDispatch({
      ...base,
      request: { brief: "Build it", idea: "idea-1", label: "builder", kind: "claude", model: "opus" },
      usage: [usageOf("claude", 5), usageOf("agy", 80), usageOf("codex", 60)],
    });
    expect(d).toMatchObject({ kind: "agy", model: "gemini-4-hydrogen-high" });
  });

  it("a heavy request gets the heavy model of the provider chosen by usage", () => {
    const d = decideDispatch({
      ...base,
      request: { brief: "Redesign it", idea: "idea-1", label: "architect", tier: "heavy", tierReason: "cross-module design" },
      usage: [usageOf("agy", 80), usageOf("codex", 60), usageOf("claude", 50)],
    });
    expect(d).toMatchObject({ kind: "agy", model: "gemini-4-neon-high", tier: "heavy" });
    expect(d).not.toHaveProperty("tierDowngraded");
  });

  it("a heavy request runs light when the chosen provider is under the headroom floor", () => {
    const d = decideDispatch({
      ...base,
      request: { brief: "Redesign it", idea: "idea-1", label: "architect", kind: "claude", tier: "heavy", tierReason: "hard" },
      usage: [usageOf("claude", 20), usageOf("codex", 15)],
    });
    expect(d).toMatchObject({ kind: "claude", model: "sonnet", tier: "light", tierDowngraded: true });
  });

  it("an escalation to heavy does not reuse a warm light chat", () => {
    const warmLight = {
      pane: "w1:pw1",
      state: "idle" as const,
      idleSince: NOW - 60_000,
      kind: "agy",
      model: null,
      launchArgs: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
      lastTask: { id: "t1", label: "builder", idea: "idea-1" },
      sessionId: "sess-1",
    };
    const usage = [usageOf("agy", 80), usageOf("codex", 60)];
    const light = decideDispatch({ ...base, slots: [warmLight], usage, request: { brief: "fix", idea: "idea-1", label: "builder", followUp: "builder" } });
    expect(light.action).toBe("reuse-chat");
    const heavy = decideDispatch({
      ...base,
      slots: [warmLight],
      usage,
      request: { brief: "fix", idea: "idea-1", label: "builder", followUp: "builder", tier: "heavy", tierReason: "light missed it" },
    });
    expect(heavy).toMatchObject({ action: "fresh-session", pane: "w1:pw1", kind: "agy", model: "gemini-4-neon-high", tier: "heavy" });
  });

  it("refuses an unknown tier", () => {
    expect(() =>
      decideDispatch({ ...base, request: { brief: "x", idea: "i", label: "l", tier: "medium" }, usage: [usageOf("codex", 60)] }),
    ).toThrow(/tier must be/);
  });

  it("starts the worker with the default model and effort flag", async () => {
    const starts: StartInPaneInput[] = [];
    const executor: DispatchExecutor = {
      async splitWorkerPane() {
        return { paneId: "w1:pw1" };
      },
      async startInPane(input) {
        starts.push(input);
        return { paneId: input.paneId, agentId: "agent-1", sessionId: "sess-1" };
      },
      async prompt() {},
      async assign() {},
    };
    const coordinator = new DispatchCoordinator(executor, undefined, DEFAULTS);
    const r = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: [],
      request: { brief: "Build it", idea: "idea-1", label: "builder" },
      usage: [usageOf("codex", 72), usageOf("agy", 71)],
      now: NOW,
    });
    expect(r.status).toBe("dispatched");
    expect(starts[0]?.args).toEqual(["--model", "gpt-6.2-sol", "-c", 'model_reasoning_effort="medium"']);
  });
});
