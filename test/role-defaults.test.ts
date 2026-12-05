// Role defaults (config/worker-defaults.json): default model and effort per role and provider.
// Executors get them through dispatch; orchestrators get them when the server starts one.

import { describe, expect, it } from "vitest";
import {
  decideDispatch,
  DispatchCoordinator,
  type DispatchExecutor,
  type ExecutorDefaults,
  type StartInPaneInput,
} from "../server/dispatch.ts";
import { effortArgs, loadRoleDefaults, orchestratorLaunchArgs, parseRoleDefaults } from "../server/roleDefaults.ts";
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
  codex: { model: "gpt-6.2-sol", effort: "high" },
  claude: { model: "sonnet", effort: "high" },
  agy: { model: "gemini-4-hydrogen-xhigh" },
};

describe("role defaults file", () => {
  it("the repository file gives a model for every role and provider", () => {
    const d = loadRoleDefaults(undefined, () => {
      throw new Error("the defaults file must load");
    });
    for (const role of ["orchestrator", "executor"] as const) {
      for (const kind of ["claude", "codex", "agy"] as const) {
        expect(d[role][kind]?.model, `${role}.${kind}`).toBeTruthy();
      }
    }
  });

  it("drops unknown roles, kinds and non-string values", () => {
    expect(
      parseRoleDefaults({
        executor: { codex: { model: "m", effort: 3 }, gemini: { model: "x" }, agy: "bad" },
        reviewer: { claude: { model: "opus" } },
      }),
    ).toEqual({ orchestrator: {}, executor: { codex: { model: "m" } } });
    expect(parseRoleDefaults(null)).toEqual({ orchestrator: {}, executor: {} });
  });

  it("a missing file gives empty defaults and logs once", () => {
    const logs: string[] = [];
    expect(loadRoleDefaults("/nonexistent/worker-defaults.json", (m) => logs.push(m))).toEqual({ orchestrator: {}, executor: {} });
    expect(logs).toHaveLength(1);
  });
});

describe("effort and orchestrator launch args", () => {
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
    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-sol" });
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
    expect(d).toMatchObject({ kind: "agy", model: "gemini-4-hydrogen-xhigh" });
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
    expect(starts[0]?.args).toEqual(["--model", "gpt-6.2-sol", "-c", 'model_reasoning_effort="high"']);
  });
});
