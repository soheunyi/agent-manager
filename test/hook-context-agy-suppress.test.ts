// Verifies contextHeader emission is suppressed for agy-app (visible userMessage bubble)
// while kept enabled for Claude and Codex desktop hooks (hidden additionalContext).

import { describe, expect, it } from "vitest";
import { shouldEmitHookContext } from "../server/hookContext.ts";

describe("shouldEmitHookContext", () => {
  it("suppresses agy-app while allowing claude-app and codex-app", () => {
    expect(shouldEmitHookContext("agy-app")).toBe(false);
    expect(shouldEmitHookContext("claude-app")).toBe(true);
    expect(shouldEmitHookContext("codex-app")).toBe(true);
    expect(shouldEmitHookContext("herdr")).toBe(true);
  });
});
