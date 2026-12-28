// Tidy on maps with uneven places and with groups that are not chosen. Invented maps only.
import { describe, expect, it } from "vitest";
import { tidy, type Placed } from "../web/src/research/tidy.ts";

const note = (id: string, x: number, y: number, group: string | null = null): Placed => ({ id, x, y, w: 288, h: 160, group });

describe("tidying uneven places", () => {
  it("leaves notes exactly where they are when nothing is wrong", () => {
    const notes = [note("a", 0.2, 0.1), note("b", 700.3, 13.7), note("c", 33.333, 900.9, "g"), note("d", 400.1, 900.7, "g")];
    expect(tidy(notes, [])).toEqual(new Map());
    const near = [note("a", 0.2, 0.1), note("b", 340.3, 0.7)];
    expect(tidy(near, [{ from: "a", to: "b" }])).toEqual(new Map());
  });

  it("names only notes that really moved", () => {
    const notes = [note("a", 0.2, 0.1), note("b", 40.3, 60.7), note("far", 3000.1, 2000.7)];
    const moved = tidy(notes, []);
    expect(moved.size).toBeGreaterThan(0);
    expect(moved.has("far")).toBe(false);
    for (const { x, y } of moved.values()) expect(Number.isInteger(x) && Number.isInteger(y)).toBe(true);
  });
});

it("keeps chosen notes out of the frame of a group that stays", () => {
  // The free spot in the middle belongs to the group.
  const group = [note("a", 0, 0, "g"), note("b", 1000, 0, "g"), note("c", 0, 800, "g"), note("d", 1000, 800, "g")];
  const notes = [...group, note("x", 500, 100), note("y", 520, 130)];
  const edges = [{ from: "a", to: "x" }, { from: "x", to: "y" }];
  const moved = tidy(notes, edges, new Set(["x", "y"]));
  expect(moved.size).toBeGreaterThan(0);
  expect([...moved.keys()].filter((id) => !["x", "y"].includes(id))).toEqual([]);
  for (const { x, y } of moved.values()) expect(x + 288 <= 0 || x >= 1288 || y + 160 <= 0 || y >= 960).toBe(true);
});
