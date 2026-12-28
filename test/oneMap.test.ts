// The one map of a workstream, beside its conversation: which view a saved choice gives, and what its head offers.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkstreamView } from "../shared/types.ts";
import { IdeaMap, type OverviewMap } from "../web/src/IdeaMap.tsx";
import type { Frame } from "../web/src/overview/Frame.tsx";
import { useColumns } from "../web/src/overview/useColumns.ts";

afterEach(() => vi.unstubAllGlobals());

const frame = (width: number, more: Partial<Frame> = {}): Frame =>
  ({ width, narrow: width <= 840, split: width >= 1160, sideOpen: true, toggleSide: () => {}, closeDrawer: () => {}, ...more });

/** What the page gets from what this browser has kept. */
function columns(kept: Record<string, unknown>, at: Frame, options?: { full?: boolean }) {
  vi.stubGlobal("localStorage", { getItem: (key: string) => (key in kept ? JSON.stringify(kept[key]) : null), setItem: () => {} });
  let got!: ReturnType<typeof useColumns>;
  renderToStaticMarkup(createElement(() => {
    got = useColumns(at, options);
    return null;
  }));
  return got;
}

describe("the view of a workstream page", () => {
  const one = { full: false };

  it("puts the conversation beside a map that was left in full view", () => {
    const { view, column } = columns({ "am-overview-view": "map", "am-overview-talk-width": 700 }, frame(1440), one);
    expect(view).toBe("split");
    // The width of the conversation beside the full map says nothing about the width of the map.
    expect(column).toEqual(columns({}, frame(1440), one).column);
  });

  it("keeps the other choices, and the width of the map", () => {
    expect(columns({ "am-overview-view": "list" }, frame(1440), one).view).toBe("list");
    expect(columns({ "am-overview-view": "split", "am-overview-map-width": 720 }, frame(1440), one).column?.width).toBe(720);
    expect(columns({ "am-overview-view": "map", "am-overview-map-width": 720 }, frame(1440), one).column?.width).toBe(720);
    expect(columns({ "am-overview-view": "wide", "am-overview-map-width": -4 }, frame(1440), one).view).toBe("split");
  });

  it("gives the page to the map or the conversation where there is no room for both", () => {
    expect(columns({ "am-overview-view": "map" }, frame(390), one)).toMatchObject({ view: "map", column: null });
    expect(columns({ "am-overview-view": "map" }, frame(1000), one)).toMatchObject({ view: "map", column: null });
    expect(columns({ "am-overview-view": "split" }, frame(390), one).view).toBe("list");
  });

  it("leaves the full map of the hub as it was", () => {
    expect(columns({ "am-overview-view": "map", "am-overview-talk-width": 500 }, frame(1440))).toMatchObject({ view: "map", column: { width: 500 } });
  });
});

describe("the head of the Agents map", () => {
  const ws: WorkstreamView = { id: "w", name: "Birds", mainId: null, threadIds: [] };
  const head = (overview: Pick<OverviewMap, "expanded" | "column">) => renderToStaticMarkup(createElement(IdeaMap, {
    ws, ideas: [], rootFinding: null, members: [], allAgents: [], now: 0, flash: () => {}, renderOpen: () => null,
    overview: { cards: new Map(), inspectorHost: null, onExpandedChange: () => {}, ...overview },
  }));

  it("has no full view beside the conversation, and keeps the zoom", () => {
    const html = head({ expanded: false, column: { title: null, tools: "to the list", fixed: true } });
    expect(html).not.toMatch(/full view/i);
    expect(html).toContain("to the list");
    expect(html).toContain('aria-label="New agent"');
    expect(html).toContain("react-flow__controls");
  });

  it("still has one on the hub", () => {
    expect(head({ expanded: false, column: { title: null, tools: null } })).toContain('aria-label="Full view"');
    expect(head({ expanded: true, column: { title: null, tools: null } })).toContain('aria-label="Close full view"');
  });
});
