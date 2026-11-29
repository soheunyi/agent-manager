import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { busyMs, segments } from "../shared/timeline.ts";

describe("segments", () => {
  it("clips to the window and lets the last status run to the end", () => {
    const segs = segments(
      [
        { status: "idle", at: 0 },
        { status: "working", at: 150 },
        { status: "idle", at: 180 },
      ],
      100,
      200,
    );
    expect(segs).toEqual([
      { status: "idle", from: 100, to: 150 },
      { status: "working", from: 150, to: 180 },
      { status: "idle", from: 180, to: 200 },
    ]);
    expect(busyMs(segs)).toBe(30);
  });

  it("drops recent and unknown periods and merges repeats", () => {
    const segs = segments(
      [
        { status: "unknown", at: 0 },
        { status: "active", at: 10 },
        { status: "active", at: 20 },
        { status: "recent", at: 30 },
      ],
      0,
      100,
    );
    expect(segs).toEqual([{ status: "active", from: 10, to: 30 }]);
  });

  it("ignores points after the window", () => {
    expect(segments([{ status: "working", at: 500 }], 0, 100)).toEqual([]);
  });
});

describe("Registry.statusEventsSince", () => {
  it("returns rows in the window plus each agent's last row before it", () => {
    const reg = new Registry(":memory:");
    reg.recordStatuses([{ id: "a", status: "idle" }, { id: "b", status: "idle" }], 10);
    reg.recordStatuses([{ id: "a", status: "working" }], 20);
    reg.recordStatuses([{ id: "a", status: "idle" }], 120);
    const got = reg.statusEventsSince(["a"], 100);
    expect([...got.keys()]).toEqual(["a"]);
    expect(got.get("a")!.map((r) => [r.status, r.at])).toEqual([
      ["working", 20],
      ["idle", 120],
    ]);
  });
});
