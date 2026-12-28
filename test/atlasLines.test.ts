// Where the lines of the research map run, and how Tidy moves notes for them. Invented maps only.
import { describe, expect, it, vi } from "vitest";
import type { AtlasMap, AtlasNote, AtlasView } from "../shared/projectAtlas.ts";
import { arrange, courseOf, drawLines, facing, joinCards, pointAt, type Card, type Join } from "../web/src/research/lines.ts";
import { ResearchStore, type ResearchApi } from "../web/src/research/store.ts";
import { tidy, type Placed } from "../web/src/research/tidy.ts";

const card = (id: string, x: number, y: number, w = 200, h = 100): Card => ({ id, x, y, w, h });
const edge = (from: string, to: string) => ({ from, to });
const joinsOf = (cards: readonly Card[], edges: { from: string; to: string }[]): Join[] => {
  const { joins, at } = joinCards(cards, edges);
  for (const [c, here] of at) arrange(c, here);
  return joins.filter((j) => j !== null);
};
/** The point of the arrowhead, and where the line starts. */
const ends = (j: Join) => ({ start: courseOf(j).curve[0], tip: courseOf(j).head[0] });

describe("the places of lines on a note", () => {
  const hub = card("hub", 500, 500);
  const around = [card("up", 900, 200), card("level", 900, 500), card("down", 900, 800)];

  it("spaces arriving and leaving lines evenly on a side, in the order of the other notes", () => {
    const joins = joinsOf([hub, ...around], [edge("down", "hub"), edge("hub", "up"), edge("level", "hub")]);
    expect(joins.map((j) => (j.from.id === "hub" ? j.start : j.end))).toEqual([3 / 4, 1 / 4, 2 / 4]);
    expect(ends(joins[1]!).start).toEqual([700, 525]);
    expect(ends(joins[0]!).tip).toEqual([701.5, 575]);
  });

  it("gives each side its own places", () => {
    const joins = joinsOf([hub, card("left", 0, 500), card("right", 1000, 500), card("above", 500, 0)], [edge("hub", "left"), edge("right", "hub"), edge("above", "hub")]);
    expect(joins.map((j) => [j.side, j.start, j.end])).toEqual([["left", 0.5, 0.5], ["left", 0.5, 0.5], ["bottom", 0.5, 0.5]]);
  });

  it("settles notes at the same height by their name, however the map lists them", () => {
    const cards = [hub, card("p", 900, 500), card("q", 1300, 500)];
    const place = (edges: { from: string; to: string }[]) => Object.fromEntries(joinsOf(cards, edges).map((j) => [j.to.id, j.start]));
    expect(place([edge("hub", "q"), edge("hub", "p")])).toEqual(place([edge("hub", "p"), edge("hub", "q")]));
  });

  it("does not cross two lines between the same two notes", () => {
    const [there, back] = joinsOf([hub, card("other", 900, 700)], [edge("hub", "other"), edge("other", "hub")]);
    expect(there!.start < back!.end).toBe(there!.end < back!.start);
  });

  it("leaves out a line to a note that is gone, and one to itself", () => {
    const { lines } = drawLines([hub, card("a", 900, 500)], [edge("hub", "gone"), edge("hub", "hub"), edge("hub", "a")]);
    expect(lines.map(Boolean)).toEqual([false, false, true]);
    expect(lines[2]!.line.startsWith("M700 550C")).toBe(true);
  });

  it("follows a note that gets taller", () => {
    const edges = [edge("hub", "up"), edge("hub", "level")];
    const [low, tall] = [hub, { ...hub, h: 200 }].map((h) => joinsOf([h, ...around], edges).map((j) => Math.round(ends(j).start[1])));
    expect(low).toEqual([533, 567]);
    expect(tall).toEqual([567, 633]);
  });

  it("keeps the order while a note is dragged past another, until the lines on the side change", () => {
    const edges = [edge("hub", "up"), edge("hub", "level")];
    const at = (y: number) => [hub, card("up", 900, y), around[1]!];
    const before = drawLines(at(200), edges);
    const starts = (d: ReturnType<typeof drawLines>) => d.lines.map((l) => Number(/^M\S+ ([\d.]+)/.exec(l!.line)![1]));
    expect(starts(drawLines(at(640), edges, before.order))).toEqual(starts(before));
    const dropped = starts(drawLines(at(640), edges));
    expect(dropped).toEqual([...starts(before)].reverse());
    // Another line on the side makes the kept order useless.
    const more = [...edges, edge("hub", "down")];
    expect(drawLines([...at(640), around[2]!], more, before.order)).toEqual(drawLines([...at(640), around[2]!], more));
  });
});

describe("the run of a line", () => {
  const a = card("a", 0, 0);
  const spots = [-900, -420, -215, 0, 215, 420, 900].flatMap((x) => [-700, -290, -104, 0, 104, 290, 700].map((y) => [x, y] as const)).filter(([x, y]) => Math.abs(x) > 200 || Math.abs(y) > 100);

  it("joins both notes at a right angle and never turns back", () => {
    for (const [x, y] of spots) {
      const [j] = joinsOf([a, card("b", x, y, 180, 90)], [edge("a", "b")]);
      const { curve: [p, q, r, s], head: [tip] } = courseOf(j!);
      const along = j!.side === "left" || j!.side === "right" ? 0 : 1;
      const ahead = j!.side === "right" || j!.side === "bottom" ? 1 : -1;
      expect([q[1 - along], r[1 - along], tip[1 - along]], `${x} ${y}`).toEqual([p[1 - along], s[1 - along], s[1 - along]]);
      const way = Array.from({ length: 41 }, (_, i) => pointAt([p, q, r, s], i / 40)[along] * ahead);
      expect(way.every((v, i) => i === 0 || v >= way[i - 1]! - 1e-9), `${x} ${y}`).toBe(true);
      expect((tip[along] - s[along]) * ahead).toBeGreaterThan(0);
    }
  });

  it("points at the note the line goes to, also when the direction is turned round", () => {
    const b = card("b", 500, 30);
    expect(ends(joinsOf([a, b], [edge("a", "b")])[0]!).tip).toEqual([498.5, 80]);
    expect(ends(joinsOf([a, b], [edge("b", "a")])[0]!).tip).toEqual([201.5, 50]);
  });

  it("is a mirror image on a mirrored map", () => {
    const flip = (c: Card): Card => ({ ...c, x: -c.x - c.w });
    for (const [x, y] of spots) {
      const cards = [a, card("b", x, y)];
      const [line, other] = [cards, cards.map(flip)].map((c) => courseOf(joinsOf(c, [edge("a", "b")])[0]!).curve);
      other!.forEach(([px, py], i) => {
        expect(px).toBeCloseTo(-line![i]![0]);
        expect(py).toBeCloseTo(line![i]![1]);
      });
    }
  });

  it("goes the way with room for a calm curve", () => {
    expect(facing(a, card("b", 230, 220))).toBe("bottom");
    expect(facing(a, card("b", 600, 220))).toBe("right");
    // Little room both ways: across is 230 to the side for 20 down, and 150 down for 30 to the side.
    expect(facing(a, card("b", 230, 120))).toBe("right");
  });

  it("keeps some line in front of a smaller head between notes that nearly touch", () => {
    const { curve, head } = courseOf(joinsOf([a, card("b", 210, 0)], [edge("a", "b")])[0]!);
    expect(curve[3][0]).toBeGreaterThan(curve[0][0]);
    expect(head[0][0]).toBeLessThan(210);
  });
});

const note = (id: string, x: number, y: number, h = 160, group: string | null = null): Placed => ({ id, x, y, w: 288, h, group });
const after = (notes: readonly Placed[], moved: ReturnType<typeof tidy>): Placed[] => notes.map((n) => ({ ...n, ...moved.get(n.id) }));
/** Lines as they are drawn, with the unrelated notes they run behind. */
function behind(notes: readonly Placed[], edges: { from: string; to: string }[]): string[] {
  return joinsOf(notes, edges).flatMap((j) => notes
    .filter((n) => n.id !== j.from.id && n.id !== j.to.id && Array.from({ length: 201 }, (_, i) => pointAt(courseOf(j).curve, i / 200)).some(([x, y]) => x > n.x && x < n.x + n.w && y > n.y && y < n.y + n.h))
    .map((n) => `${j.from.id}-${j.to.id} behind ${n.id}`));
}
const overlaps = (notes: readonly Placed[]): string[] =>
  notes.flatMap((a, i) => notes.slice(i + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).map((b) => `${a.id} on ${b.id}`));

// One long line, from "start" to "far", runs behind two unrelated notes. The case is the one of Research Manager.
const crowded = [note("top", 290, 169, 144), note("left", 97, 384, 173), note("right", 417, 383, 192), note("start", 121, 604, 204), note("loose", 487, 647, 225), note("far", 805, 57, 291)];
const crowdedEdges = [edge("top", "left"), edge("top", "right"), edge("start", "far")];

describe("tidying the map", () => {
  it("frees a line from behind notes and moves only what that needs", () => {
    expect(behind(crowded, crowdedEdges)).not.toEqual([]);
    const moved = tidy(crowded, crowdedEdges);
    const result = after(crowded, moved);
    expect(behind(result, crowdedEdges)).toEqual([]);
    expect(overlaps(result)).toEqual([]);
    expect(moved.size).toBeLessThan(3);
  });

  it("gives the same result every time, and leaves a tidy map alone", () => {
    const moved = tidy(crowded, crowdedEdges);
    expect(tidy(crowded, crowdedEdges)).toEqual(moved);
    expect(tidy(after(crowded, moved), crowdedEdges).size).toBe(0);
    const clear = [note("a", 0, 0), note("b", 13, 250), note("c", 700, 41)];
    expect(tidy(clear, [edge("a", "b"), edge("a", "gone")]).size).toBe(0);
    expect(tidy([], []).size).toBe(0);
  });

  it("untangles lines that cross at one note, as they are drawn there", () => {
    const notes = [note("hub", 0, 400), note("a", 600, 0), note("b", 620, 300), note("c", 610, 600), note("d", 640, 900)];
    const edges = [edge("hub", "d"), edge("a", "hub"), edge("hub", "c"), edge("b", "hub"), edge("a", "d")];
    const result = after(notes, tidy(notes, edges));
    expect([...behind(result, edges), ...overlaps(result)]).toEqual([]);
    expect(tidy(result, edges).size).toBe(0);
  });

  it("separates notes that cover each other", () => {
    const notes = [note("a", 0, 0), note("b", 40, 60)];
    expect(overlaps(after(notes, tidy(notes, [])))).toEqual([]);
  });

  it("moves only the chosen notes", () => {
    const moved = tidy(crowded, crowdedEdges, new Set(["far", "loose"]));
    expect(moved.size).toBeGreaterThan(0);
    expect([...moved.keys()].filter((id) => !["far", "loose"].includes(id))).toEqual([]);
  });

  it("moves a group as one, and inside it only when nothing else is chosen", () => {
    const notes = [note("a", 0, 0, 160, "g"), note("b", 330, 0, 160, "g"), note("wall", 0, 300), note("goal", 0, 1200)];
    const [a, b] = after(notes, tidy(notes, [edge("a", "goal")]));
    expect([b!.x - a!.x, b!.y - a!.y]).toEqual([330, 0]);
    const stacked = [note("a", 0, 0, 160, "g"), note("b", 10, 20, 160, "g"), note("c", 900, 0)];
    expect(overlaps(after(stacked, tidy(stacked, [], new Set(["a", "b"]))))).toEqual([]);
  });

  it("ends on a very large map, and still helps", () => {
    const notes = Array.from({ length: 160 }, (_, i) => note(`n${i}`, (i * 7919) % 3000, (i * 104729) % 2200, 90 + (i % 5) * 20));
    const edges = notes.slice(1).map((n, i) => edge(notes[(i * 31) % (i + 1)]!.id, n.id));
    const moved = tidy(notes, edges);
    expect(moved.size).toBeGreaterThan(0);
    expect(overlaps(after(notes, moved)).length).toBeLessThan(overlaps(notes).length);
  }, 30_000);
});

describe("several notes at once", () => {
  const plain = (id: string, x: number): AtlasNote => ({ id, text: id, x, y: 0, color: "", group: null, files: [], history: [] });
  const start = async () => {
    const map: AtlasMap = { notes: [plain("a", 0), plain("b", 100), plain("c", 200)], edges: [edge("a", "b")] };
    const at = { map, revision: 1 };
    const view = (): AtlasView => ({ state: "ready", root: "/work/a", project: "a", revision: String(at.revision), map: at.map, records: [], skipped: [], links: [] });
    const api: ResearchApi = {
      load: vi.fn(async () => view()),
      save: vi.fn(async (_ws, body) => {
        at.map = body.map;
        return { revision: String(++at.revision) };
      }),
      link: vi.fn(async () => ({ links: [] })),
    };
    const store = new ResearchStore(`w${Math.random()}`, api);
    await store.load();
    return { store, at, api };
  };

  it("are chosen one by one and let go again", async () => {
    const { store } = await start();
    store.choose("a");
    store.choose("b");
    store.choose("c");
    expect(store.chosen).toEqual(["a", "b", "c"]);
    store.choose("a");
    expect(store.chosen).toEqual(["b", "c"]);
    store.set({ editing: null });
    expect(store.chosen).toEqual(["b", "c"]);
    store.set({ selected: "a" });
    expect(store.chosen).toEqual(["a"]);
    store.choose("a");
    expect(store.chosen).toEqual([]);
  });

  it("stay chosen through a small slip of the hand, and through an undo", async () => {
    const { store } = await start();
    store.choose("a");
    store.move("b", 101, 0, false);
    store.choose("b");
    expect(store.chosen).toEqual(["a", "b"]);
    store.undo();
    expect(store.chosen).toEqual(["a", "b"]);
    store.remove("c");
    expect(store.chosen).toEqual([]);
  });

  it("move in one step that is saved, and one undo takes back", async () => {
    const { store, at, api } = await start();
    store.place(new Map());
    expect(api.save).not.toHaveBeenCalled();
    store.place(new Map([["a", { x: 5, y: 6 }], ["c", { x: 7, y: 8 }]]));
    await store.save();
    expect(at.map.notes.map((n) => [n.x, n.y])).toEqual([[5, 6], [100, 0], [7, 8]]);
    expect(at.map.edges).toEqual([edge("a", "b")]);
    const again = new ResearchStore("again", api);
    await again.load();
    expect(again.get().map).toEqual(store.get().map);
    store.undo();
    await store.save();
    expect(at.map.notes.map((n) => n.x)).toEqual([0, 100, 200]);
    expect(store.get().canUndo).toBe(false);
  });
});
