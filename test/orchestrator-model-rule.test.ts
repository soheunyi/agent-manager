// An orchestrator that named gemini-4-hydrogen-medium in every dispatch kept its workers on that model, past the
// tier defaults in config/worker-defaults.json. With defaults configured, a named model is ignored.

import { describe, expect, it } from "vitest";
import { ignoredOrchestratorModel } from "../server/actions.ts";
import { DEFAULT_AGY_MODEL, workerLaunchArgs } from "../server/dispatch.ts";

describe("orchestrator-named models", () => {
  it("ignores a named model while worker defaults are configured", () => {
    expect(ignoredOrchestratorModel("gemini-4-hydrogen-medium", true)).toBe("gemini-4-hydrogen-medium");
    expect(ignoredOrchestratorModel("  opus ", true)).toBe("opus");
  });

  it("keeps a named model when no defaults are configured", () => {
    expect(ignoredOrchestratorModel("gemini-4-hydrogen-medium", false)).toBeNull();
  });

  it("has nothing to ignore when no model is named", () => {
    expect(ignoredOrchestratorModel(undefined, true)).toBeNull();
    expect(ignoredOrchestratorModel(null, true)).toBeNull();
    expect(ignoredOrchestratorModel("   ", true)).toBeNull();
  });

  it("falls back to hydrogen high for agy, the light tier's model", () => {
    expect(DEFAULT_AGY_MODEL).toBe("gemini-4-hydrogen-high");
    expect(workerLaunchArgs("agy", null)).toEqual(["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"]);
  });
});
