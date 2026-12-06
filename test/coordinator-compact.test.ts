// Codex coordinators compact their history early (config/worker-defaults.json "compactAt").

import { describe, expect, it } from "vitest";
import { compactArgs, loadRoleDefaults, coordinatorLaunchArgs, parseRoleDefaults } from "../server/roleDefaults.ts";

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

  it("ignores compactAt for kinds without a flag, and drops values that are not positive integers", () => {
    expect(compactArgs("claude", 150000)).toEqual([]);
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
});
