// Coordinators compact their history early (config/worker-defaults.json "compactAt"): Codex and Claude
// through a CLI flag, agy through an environment variable on the coordinator's pane.

import { describe, expect, it } from "vitest";
import {
  compactArgs,
  compactEnv,
  coordinatorLaunchArgs,
  coordinatorPaneEnv,
  loadRoleDefaults,
  parseRoleDefaults,
} from "../server/roleDefaults.ts";

describe("coordinator compact limit", () => {
  it("adds the Codex compact flag after model and effort", () => {
    const d = parseRoleDefaults({ coordinator: { codex: { model: "gpt-6.2-astra", effort: "high", compactAt: 150000 } } });
    expect(coordinatorLaunchArgs(d, "codex")).toEqual([
      "--model",
      "gpt-6.2-astra",
      "-c",
      'model_reasoning_effort="high"',
      "-c",
      "model_auto_compact_token_limit=150000",
    ]);
  });

  it("adds the Claude --autocompact flag after model and effort", () => {
    const d = parseRoleDefaults({ coordinator: { claude: { model: "opus", effort: "high", compactAt: 150000 } } });
    expect(coordinatorLaunchArgs(d, "claude")).toEqual(["--model", "opus", "--effort", "high", "--autocompact", "150000"]);
  });

  it("gives Claude no flag below its 100k minimum", () => {
    expect(compactArgs("claude", 99999)).toEqual([]);
    expect(compactArgs("claude", 100000)).toEqual(["--autocompact", "100000"]);
  });

  it("sets the agy compact point as pane environment, not as arguments", () => {
    const d = parseRoleDefaults({ coordinator: { agy: { model: "gemini-4-neon-high", compactAt: 150000 } } });
    expect(coordinatorLaunchArgs(d, "agy")).toEqual(["--model", "gemini-4-neon-high"]);
    expect(coordinatorPaneEnv(d, "agy")).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "150000" });
    expect(compactEnv("codex", 150000)).toEqual({});
    expect(compactEnv("claude", 150000)).toEqual({});
    expect(compactEnv("agy", null)).toEqual({});
  });

  it("ignores compactAt for kinds without a flag, and drops values that are not positive integers", () => {
    expect(compactArgs("agy", 150000)).toEqual([]);
    for (const bad of [0, -5, 1.5, "150000", null]) {
      const d = parseRoleDefaults({ coordinator: { codex: { model: "m", compactAt: bad } } });
      expect(d.coordinator.codex).toEqual({ model: "m" });
      expect(coordinatorLaunchArgs(d, "codex")).toEqual(["--model", "m"]);
    }
  });

  it("the repository file sets a compact limit for Codex coordinators", () => {
    const d = loadRoleDefaults(undefined, () => {
      throw new Error("the defaults file must load");
    });
    expect(d.coordinator.codex?.compactAt).toBeGreaterThan(0);
    expect(coordinatorLaunchArgs(d, "codex")).toContain(`model_auto_compact_token_limit=${d.coordinator.codex?.compactAt}`);
  });

  it("the repository file sets a compact limit for Claude and agy coordinators", () => {
    const d = loadRoleDefaults(undefined, () => {
      throw new Error("the defaults file must load");
    });
    expect(coordinatorLaunchArgs(d, "claude")).toEqual(expect.arrayContaining(["--autocompact", String(d.coordinator.claude?.compactAt)]));
    expect(coordinatorPaneEnv(d, "agy")).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: String(d.coordinator.agy?.compactAt) });
  });
});
