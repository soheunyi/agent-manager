// Default view: current trees in "Not linked", and no stopped agent that a newer one replaced.

import { describe, expect, it } from "vitest";
import { dropSuperseded, isCurrent, NOT_LINKED_RECENT_MS } from "../shared/following.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const NOW = 1_800_000_000_000;

function stopped(key: string, pane: string, at: number, parentKey: string | null = "ui"): AgentView {
  return view({ key, source: "herdr", status: "stopped", parentKey, stopped: { paneId: pane, agentSession: null, stoppedAt: at } });
}

describe("isCurrent", () => {
  it("keeps working, live herdr and recent app sessions; not stopped or old app sessions", () => {
    expect(isCurrent(view({ key: "w", status: "working", lastActivityAt: 0 }), NOW)).toBe(true);
    expect(isCurrent(herdrView("w1:p1", "codex"), NOW)).toBe(true);
    expect(isCurrent(stopped("s", "w1:p1", NOW), NOW)).toBe(false);
    expect(isCurrent(view({ key: "a", lastActivityAt: NOW - NOT_LINKED_RECENT_MS + 1 }), NOW)).toBe(true);
    expect(isCurrent(view({ key: "b", lastActivityAt: NOW - NOT_LINKED_RECENT_MS - 1 }), NOW)).toBe(false);
    expect(isCurrent(view({ key: "c", lastActivityAt: null }), NOW)).toBe(false);
  });
});

describe("dropSuperseded", () => {
  it("hides stopped agents replaced in the same pane under the same parent", () => {
    const live = { ...herdrView("w6:p1", "claude"), parentKey: "ui" };
    const agents = [live, stopped("old1", "w6:p1", 1), stopped("old2", "w6:p1", 2)];
    expect(dropSuperseded(agents).map((a) => a.key)).toEqual([live.key]);
  });

  it("keeps the newest stopped one, one under another parent, and one with workers", () => {
    const agents = [
      stopped("older", "w6:p1", 1),
      stopped("newer", "w6:p1", 2),
      stopped("other-parent", "w6:p1", 1, "ui2"),
      stopped("has-kids", "w6:p2", 1),
      stopped("newer-p2", "w6:p2", 2),
      view({ key: "kid", parentKey: "has-kids" }),
    ];
    expect(dropSuperseded(agents).map((a) => a.key)).toEqual(["newer", "other-parent", "has-kids", "newer-p2", "kid"]);
  });
});
