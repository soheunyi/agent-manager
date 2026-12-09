// Issue #77: after a codex coordinator stopped, "Start coordinator" on the workstream card offered
// claude by default, so the replacement switched provider. The control now preselects the kind of the
// coordinator it replaces.

import { describe, expect, it } from "vitest";
import { defaultCoordinatorKind } from "../web/src/coordinatorKind.ts";

describe("defaultCoordinatorKind", () => {
  it("keeps the previous coordinator's provider", () => {
    expect(defaultCoordinatorKind("codex")).toBe("codex");
    expect(defaultCoordinatorKind("claude")).toBe("claude");
    expect(defaultCoordinatorKind("agy")).toBe("agy-cli");
    expect(defaultCoordinatorKind("agy-cli")).toBe("agy-cli");
  });

  it("falls back to claude without a previous coordinator or for an unknown kind", () => {
    expect(defaultCoordinatorKind(null)).toBe("claude");
    expect(defaultCoordinatorKind(undefined)).toBe("claude");
    expect(defaultCoordinatorKind("unknown")).toBe("claude");
  });
});
