import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { MessageView } from "../shared/types.ts";
import { buildOverviewDataset } from "../web/src/fixtures/overviewFixtures.ts";
import { validateFixtureDataset } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { measureOverviewBox, overviewFit, overviewViewport, stackLayout } from "../web/src/ideaLayout.ts";
import { LAST_LOOK_KEY, LOOK_GAP_MS, nextLook, readLooks, recordLook } from "../web/src/overview/lastLook.ts";
import {
  activeRows, changesSince, clock, duration, ideaGlyph, ideaLine, ideaRows, latestFindings, mergeMessages, needsOf, since, strayNeeds, type World,
} from "../web/src/overview/model.ts";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";
import { view } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 5, 10, 14, 0).getTime();

function world(change: Partial<World> = {}): World {
  const { snapshot } = buildOverviewDataset(NOW);
  const base = { agents: snapshot.agents, workstreams: snapshot.workstreams!, ideas: snapshot.ideas!, held: [], now: NOW, ...change };
  return { ...base, places: placeIndex(base.agents, base.workstreams, base.ideas) };
}
const birds = (w: World) => w.workstreams.find((x) => x.id === "ws-birds")!;

describe("last look", () => {
  it("has no baseline on the first look, and keeps one through a visit", () => {
    const first = nextLook(undefined, NOW);
    expect(first).toEqual({ since: null, seen: NOW });
    expect(nextLook(first, NOW + 5 * MIN)).toEqual({ since: null, seen: NOW + 5 * MIN });
  });

  it("starts a new look only after a real absence", () => {
    const before = { since: NOW - 9 * HOUR, seen: NOW };
    expect(nextLook(before, NOW + LOOK_GAP_MS).since).toBe(NOW - 9 * HOUR);
    expect(nextLook(before, NOW + LOOK_GAP_MS + 1)).toEqual({ since: NOW, seen: NOW + LOOK_GAP_MS + 1 });
  });

  it("never moves back when a clock or another tab is behind", () => {
    expect(nextLook({ since: 1, seen: NOW }, NOW - HOUR)).toEqual({ since: 1, seen: NOW });
  });

  it("keeps what another tab wrote, and survives unreadable or blocked storage", () => {
    const data = new Map([[LAST_LOOK_KEY, JSON.stringify({ other: { since: 1, seen: 2 }, broken: { seen: "x" } })]]);
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    recordLook("ws", NOW, storage);
    expect(JSON.parse(data.get(LAST_LOOK_KEY)!)).toEqual({ other: { since: 1, seen: 2 }, ws: { since: null, seen: NOW } });
    expect(readLooks("not json")).toEqual({});
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => {} };
    expect(recordLook("ws", NOW, blocked)).toEqual({ since: null, seen: NOW });
  });
});

describe("what changed", () => {
  const w = world();
  const findings = latestFindings(w.ideas.filter((i) => i.workstreamId === "ws-birds"), null);

  it("lists findings after the last look, newest first", () => {
    const { heading, rows } = changesSince(findings, NOW - 20 * HOUR, NOW);
    expect(heading).toBe("Since yesterday, 18:00");
    expect(rows.map((r) => r.id)).toEqual(["i-priors", "i-gating", "i-quant"]);
  });

  it("keeps the last finding when nothing is new", () => {
    const { heading, rows } = changesSince(findings, NOW - HOUR, NOW);
    expect(heading).toBe("Nothing new since 13:00");
    expect(rows.map((r) => r.id)).toEqual(["i-priors"]);
  });

  it("does not call anything new on the first look", () => {
    expect(changesSince(findings, null, NOW).heading).toBe("Latest findings");
    expect(changesSince([], null, NOW)).toEqual({ heading: "", rows: [] });
  });

  it("leaves out the user's own notes, and includes findings on the workstream itself", () => {
    const idea = { ...w.ideas[0]!, latestFinding: { text: "mine", at: NOW, by: "user" } };
    expect(latestFindings([idea], { text: "root", at: 1, by: "ag-main" })).toEqual([{ id: "root", idea: null, text: "root", at: 1 }]);
  });
});

describe("what needs the user", () => {
  it("puts stopped agents first, then the newest decision", () => {
    const w = world();
    expect(needsOf(birds(w), w).map((n) => n.id)).toEqual(["agent:herdr:ag-w-export", "idea:i-separate", "idea:i-priors"]);
  });

  it("includes paused exchanges of this workstream only", () => {
    const held = (id: string, workstreamId: string) => ({
      id, workstreamId, exchangeId: id, edgeKey: "a:b", fromIdeaId: "i-gating", toIdeaId: "i-labels", fromIdeaName: "A", toIdeaName: "B",
      toAgentId: "x", wakeCount: 6, wakeLimit: 6, pausedRevision: 1, createdAt: NOW - 5 * MIN,
    });
    const w = world({ held: [held("h1", "ws-birds"), held("h2", "ws-floods")] });
    expect(needsOf(birds(w), w).map((n) => n.id)).toEqual(["agent:herdr:ag-w-export", "held:h1", "idea:i-separate", "idea:i-priors"]);
    expect(ideaGlyph(w.ideas.find((i) => i.id === "i-labels")!, w)).toBe("need");
  });

  it("finds a stopped worker that belongs to no workstream", () => {
    const stray = view({
      id: "stray", key: "herdr:stray", source: "herdr", status: "blocked", dispatch: { by: "server", at: 1, task: "Lost work" },
      herdr: { paneId: "w9:p1", workspaceId: "w9", tabId: "w9:t1", name: "stray", focused: false, agentSession: "stray" },
    });
    const w = world({ agents: [...world().agents, stray] });
    expect(strayNeeds(w).map((n) => n.id)).toEqual(["agent:herdr:stray"]);
    expect(needsOf(birds(w), w).some((n) => n.id.includes("stray"))).toBe(false);
  });
});

describe("agents and Ideas", () => {
  it("shows stopped, working and recently used agents, without an idle Main", () => {
    const w = world();
    expect(activeRows(birds(w), w).map((r) => [r.agent.id, r.glyph, r.state])).toEqual([
      ["ag-w-export", "need", "Waiting 6 min"],
      ["ag-w-sweep", "work", "38 min"],
      ["ag-w-pretrain", "work", "2 h 10 min"],
      ["ag-priors", "seen", "Seen 12 min ago"],
    ]);
  });

  it("says why an Idea has no result", () => {
    const w = world();
    const line = (id: string) => ideaLine(w.ideas.find((i) => i.id === id)!, w.agents, "ag-main");
    expect(line("i-separate")).toBe("Proposed by Main");
    expect(line("i-denoiser")).toBe("No result yet");
    expect(line("i-labels")).toBeNull();
  });

  it("lists every Idea once, even when a parent is missing or two are each other's parent", () => {
    const [a, b] = world().ideas;
    const idea = (id: string, parentId: string | null) => ({ ...a!, id, parentId });
    expect(ideaRows([idea("x", null), idea("y", "x"), idea("z", "gone")]).map((r) => [r.idea.id, r.depth])).toEqual([["x", 0], ["y", 1], ["z", 0]]);
    expect(ideaRows([b!, a!]).map((r) => r.idea.id)).toEqual([a!.id, b!.id]);
  });

  it("merges the message logs, names both ends and drops the server's own notices", () => {
    const m = (id: number, fromAgentId: string | null, via: MessageView["via"], more: Partial<MessageView> = {}): MessageView =>
      ({ id, fromAgentId, via, text: `t${id}`, sentAt: id, outcome: "submitted", error: null, readAt: null, ...more });
    const notes = mergeMessages([
      { to: "Main", messages: [m(1, null, "web"), m(2, null, "am")] },
      { to: "Gating", messages: [m(3, "x", "am", { outcome: "queued" })] },
    ], (id) => id.toUpperCase());
    expect(notes.map((n) => `${n.from} to ${n.to}: ${n.state}`)).toEqual(["X to Gating: Not read yet", "You to Main: null"]);
  });
});

it("writes times the way people say them", () => {
  expect([20_000, 38 * MIN, 2 * HOUR, 130 * MIN, 50 * HOUR].map(duration)).toEqual(["under 1 min", "38 min", "2 h", "2 h 10 min", "2 days"]);
  expect([20_000, 38 * MIN, 119 * MIN, 50 * HOUR].map(since)).toEqual(["just now", "38 min ago", "2 h ago", "2 days ago"]);
  expect([0, 20, 70, 300].map((h) => clock(NOW - h * HOUR, NOW))).toEqual(["14:00", "Yesterday, 18:00", "Sunday, 16:00", "29 May"]);
});

describe("map layout", () => {
  const node = (id: string, parentId: string | null, depth: number) => ({ id, parentId, ...measureOverviewBox(id, depth === 0 ? "root" : depth === 1 ? "label" : "card", depth, false) });
  const nodes = [node("ws", null, 0), node("one", "ws", 1), node("two", "ws", 1), node("one-a", "one", 2), node("one-b", "one", 2), node("two-a", "two", 2)];

  it("keeps the sidebar's order from top to bottom, without overlaps", () => {
    const at = stackLayout(nodes);
    const ys = (ids: string[]) => ids.map((id) => at.get(id)!.y);
    expect(ys(["one", "two"])).toEqual([...ys(["one", "two"])].sort((a, b) => a - b));
    const cards = ys(["one-a", "one-b", "two-a"]);
    expect(cards[1]! - cards[0]!).toBeGreaterThanOrEqual(46);
    expect(cards[2]! - cards[1]!).toBeGreaterThanOrEqual(46);
    expect(at.get("one")!.y).toBe((cards[0]! + cards[1]!) / 2);
  });

  it("shows the whole map when it stays readable, else the part around Main", () => {
    const bounds = { minX: 10, minY: 0, maxX: 610, maxY: 300, width: 600, height: 300 };
    const root = { center: { x: 37, y: 150 }, box: { width: 54, height: 28 } };
    expect(overviewFit(bounds, { width: 700, height: 400 })).toBe(1);
    expect(overviewViewport(bounds, { width: 700, height: 400 }, root)).toEqual({ x: 22, y: 50, zoom: 1 });
    expect(overviewFit(bounds, { width: 380, height: 400 })).toBeNull();
    const near = overviewViewport(bounds, { width: 380, height: 400 }, root);
    expect(near.y + 150 * near.zoom).toBeCloseTo(200);
  });
});

describe("page", () => {
  const render = (change: object = {}) => {
    const { snapshot } = buildOverviewDataset(NOW);
    const next = { ...snapshot, ...change };
    return renderToStaticMarkup(createElement(OverviewShell, {
      snapshot: next, places: placeIndex(next.agents, next.workstreams ?? [], next.ideas ?? []), now: NOW, lost: false, section: "workstreams",
      onSection: () => {}, onPrevious: () => {}, flash: () => {}, renderOpen: () => null, children: null,
    }));
  };

  it("shows the workstream, the lead finding, what waits and who works", () => {
    const html = render();
    for (const text of ["Bird-call detection in noisy field recordings", "Co-occurrence priors cut false positives", "Worker stopped for permission", "Sweep gate thresholds across 14 sites", "Coastal flood nowcasting"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/Router|To-dos/);
  });

  it("offers a first workstream when there is none", () => {
    expect(render({ workstreams: [], ideas: [], agents: [] })).toContain("Start a workstream");
  });

  it("shows only the hub's workstreams when a hub is mounted", () => {
    const html = render({ hubMailWorkstreams: [{ id: "h", name: "Ledgers" }], hubCatalogRevision: "1" });
    expect(html).toContain("Ledgers");
    expect(html).not.toContain("Coastal flood nowcasting");
    expect(html).not.toContain("Write a message");
  });
});

it("has a valid sample dataset", () => {
  expect(validateFixtureDataset(loadFixtureDataset("overview"))).toBe(true);
});

describe("palette", () => {
  const css = fs.readFileSync(new URL("../web/src/overview/overview.css", import.meta.url), "utf8");
  const [light, dark] = [...css.matchAll(/:root \{([^}]*)\}/g)].map((m) =>
    Object.fromEntries([...m[1]!.matchAll(/--ov-([\w-]+): (#[0-9a-f]{6});/g)].map((t) => [t[1]!, t[2]!]))) as [Record<string, string>, Record<string, string>];
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  const text: [string, string][] = [
    ...["ink", "ink-2", "ink-3", "select-ink", "bad"].flatMap((ink) => ["page", "ground", "card"].map((on): [string, string] => [ink, on])),
    ["need-ink", "page"], ["ink", "fill"], ["ink", "fill-hover"], ["ink-3", "fill"], ["select-ink", "select-bg"], ["on-select", "select"], ["on-select", "select-hover"], ["on-root", "root"], ["on-rail", "rail"],
  ];
  it.each([["light", light], ["dark", { ...light, ...dark }]] as const)("keeps %s text readable and the amber mark visible", (_name, colors) => {
    const low = [
      ...text.filter(([ink, on]) => contrast(colors[ink]!, colors[on]!) < 4.5),
      ...["page", "ground", "card", "rail"].filter((on) => contrast(colors.need!, colors[on]!) < 3).map((on) => ["need", on]),
    ];
    expect(low).toEqual([]);
  });
});
