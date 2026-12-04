// herdr can report a new session ID for the same agy agent every few seconds. The registry must keep
// one record (and its idea and label) for that agent, and must not mark it stopped.

import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { herdrView } from "./helpers.ts";

describe("agy session flicker", () => {
  it("keeps one live record per agy pane while the session ID changes", () => {
    const reg = new Registry(":memory:");
    const first = reg.reconcile([herdrView("w8:p8", "agy", "s1")], 0, true).get("herdr:w8:p8")!;
    for (const [t, s] of [[10, "s2"], [20, "s3"], [30, null]] as const) {
      const row = reg.reconcile([herdrView("w8:p8", "agy", s ?? undefined)], t, true).get("herdr:w8:p8")!;
      expect(row.id).toBe(first.id);
      expect(row.agent_session).toBe("s1");
    }
    expect(reg.recentlyStoppedHerdr(0)).toEqual([]);
  });

  it("does not take over another pane's record when two agy panes report the same session", () => {
    const reg = new Registry(":memory:");
    const rows = reg.reconcile([herdrView("w8:p4", "agy", "a"), herdrView("w8:p8", "agy", "b")], 0, true);
    const again = reg.reconcile([herdrView("w8:p4", "agy", "a"), herdrView("w8:p8", "agy", "a")], 10, true);
    expect(again.get("herdr:w8:p4")!.id).toBe(rows.get("herdr:w8:p4")!.id);
    expect(again.get("herdr:w8:p8")!.id).toBe(rows.get("herdr:w8:p8")!.id);
  });

  it("still starts a new record for a new claude session in the same pane", () => {
    const reg = new Registry(":memory:");
    const a = reg.reconcile([herdrView("w1:p1", "claude", "c1")], 0, true).get("herdr:w1:p1")!;
    const b = reg.reconcile([herdrView("w1:p1", "claude", "c2")], 10, true).get("herdr:w1:p1")!;
    expect(b.id).not.toBe(a.id);
  });

  it("reuses a stopped agy record when its session comes back in a fresh pane (revive)", () => {
    const reg = new Registry(":memory:");
    const a = reg.reconcile([herdrView("w8:p8", "agy", "conv")], 0, true).get("herdr:w8:p8")!;
    reg.reconcile([], 10, true);
    const b = reg.reconcile([herdrView("w8:p9", "agy", "conv")], 20, true).get("herdr:w8:p9")!;
    expect(b.id).toBe(a.id);
  });
});
