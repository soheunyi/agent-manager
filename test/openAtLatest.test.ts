// A conversation opens at its newest message, and at the message being read when the user comes back to it.
import { describe, expect, it } from "vitest";
import { openingTop, sawNewest, type ReadingPlace } from "../web/src/overview/conversation.ts";

// Four messages, each 100 high.
const entries = [1, 2, 3, 4].map((n) => ({ key: `m${n}`, at: n * 1000 }));
const topOf = (i: number): number | undefined => (i < entries.length ? i * 100 : undefined);
const open = (left?: ReadingPlace) => openingTop(entries, left, topOf, 400);

describe("where a conversation opens", () => {
  it("opens at the end after a reload, when no place is known", () => {
    expect(open()).toBe(400);
    expect(openingTop([], undefined, () => undefined, 0)).toBe(0);
  });

  it("comes back to the message that was being read", () => {
    expect(open({ entry: "m2", at: 2000, past: 30 })).toBe(130);
    expect(open({ entry: "m1", at: 1000, past: 0 })).toBe(0);
  });

  it("goes to the next message in time when that one is gone, and to the end when none is left", () => {
    expect(open({ entry: "gone", at: 2500, past: 30 })).toBe(200);
    expect(open({ entry: "gone", at: 9000, past: 30 })).toBe(400);
  });

  it("goes to the end when the message is not on the page", () => {
    expect(openingTop(entries, { entry: "m3", at: 3000, past: 5 }, () => undefined, 400)).toBe(400);
  });
});

describe("when the newest message counts as seen", () => {
  it("counts only at the end of a conversation that is on screen", () => {
    expect(sawNewest({ atEnd: true, shown: true, waiting: false })).toBe(true);
    expect(sawNewest({ atEnd: false, shown: true, waiting: false })).toBe(false);
  });

  it("does not count behind the map, or while the place that was being read is not back yet", () => {
    expect(sawNewest({ atEnd: true, shown: false, waiting: false })).toBe(false);
    expect(sawNewest({ atEnd: true, shown: true, waiting: true })).toBe(false);
  });
});
