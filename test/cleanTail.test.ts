// Pane tails in worker notices drop TUI chrome (dividers, prompts, shortcut bars).

import { describe, expect, it } from "vitest";
import { cleanTail } from "../server/health.ts";

// Captured from an Antigravity worker (w8:p4) in the 2026-12-03 live test.
const AGY = `
────────────────────────────────────────────────────────────
> In /Users/soheunyi/agent_manager, append exactly one line

  Finish with a short summary of what you changed and what is not done.

● Read(~/agent_manager/scratch/notice-test.txt) (ctrl+o to expand)

  → Changed: Created scratch/notice-test.txt.


  → Not done: Nothing remains for this task.

────────────────────────────────────────────────────────────────────────
>
────────────────────────────────────────────────────────────────────────
? for shortcuts                  accept-edits · Gemini 4 Hydrogen · high
`;

const CODEX = `• Done, tests pass.

  Worked for 7s • 10:51 PM


› Ask Codex to do anything

  ← for agents · ? for shortcuts
`;

describe("cleanTail", () => {
  it("keeps the worker's result and drops Antigravity chrome", () => {
    const out = cleanTail(AGY);
    expect(out).toContain("→ Changed: Created scratch/notice-test.txt.");
    expect(out).toContain("→ Not done: Nothing remains for this task.");
    expect(out).not.toMatch(/───|for shortcuts|^>\s*$/m);
    expect(out).not.toMatch(/\n\n\n/);
    expect(out.startsWith("> In /Users")).toBe(true);
  });

  it("drops the Codex prompt and shortcut bar", () => {
    const out = cleanTail(CODEX);
    expect(out).toBe("• Done, tests pass.\n\n  Worked for 7s • 10:51 PM");
  });

  it("keeps a prompt line that has text and short dashes in content", () => {
    expect(cleanTail("> run it\n- a -- b\n")).toBe("> run it\n- a -- b");
  });
});
