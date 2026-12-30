import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixtureViteConfig from "../vite.fixture.config.ts";
import {
  FixtureStore,
  resolveFixtureConfig,
  setRuntimeFixtureForTest,
  validateFixtureDataset,
} from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { App } from "../web/src/App.tsx";
import { FrameView, SPLIT_MIN, useFrame, type Frame } from "../web/src/overview/Frame.tsx";
import { useColumns } from "../web/src/overview/useColumns.ts";
import {
  createIdea,
  createWorkstream,
  patchIdea,
  readTimeline,
  resolveIdea,
} from "../web/src/api.ts";

afterEach(() => {
  setRuntimeFixtureForTest(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A window this wide with nothing kept in the browser, after the given presses. */
function pageAt(width: number, presses: ((frame: Frame) => void)[] = []) {
  vi.stubGlobal("window", { innerWidth: width });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  const left = [...presses];
  let got!: Frame & Pick<ReturnType<typeof useColumns>, "view" | "column">;
  const html = renderToStaticMarkup(createElement(() => {
    const frame = useFrame();
    const { view, column } = useColumns(frame, { full: false });
    left.shift()?.(frame);
    got = { ...frame, view, column };
    return createElement(FrameView, { frame, rail: "the rail", side: "the list", children: "the conversation" });
  }));
  return { ...got, html };
}

describe("M1a width-aware map and narrow surface layout", () => {
  it("puts the map beside the conversation only where both keep a usable width", () => {
    // A wide window has room for both, and the map gets the larger first width there.
    expect(pageAt(1800).column!.width).toBeGreaterThan(pageAt(1180).column!.width);
    for (const width of [SPLIT_MIN, 1180, 1440, 1800]) {
      const { view, column, split } = pageAt(width);
      expect(split).toBe(true);
      expect(view).toBe("split");
      expect(column!.width).toBeGreaterThanOrEqual(360);
      expect(width - 56 - column!.width).toBeGreaterThanOrEqual(400);
    }
    // Below that the map would be crushed, so one of them has the page, with the list as its column.
    expect(pageAt(SPLIT_MIN - 1)).toMatchObject({ split: false, view: "list" });
    expect(pageAt(960)).toMatchObject({ split: false, view: "list", column: { width: 264 } });
    // A phone has no second column at all.
    expect(pageAt(640)).toMatchObject({ view: "list", column: null });
    expect(pageAt(360)).toMatchObject({ view: "list", column: null });
  });

  it("enforces at most one active surface on narrow viewports", () => {
    expect(pageAt(360).narrow).toBe(true);
    expect(pageAt(840).narrow).toBe(true);
    expect(pageAt(841).narrow).toBe(false);
    const toggle = (f: Frame) => f.toggleSide();
    const close = (f: Frame) => f.closeDrawer();
    const drawers = (presses: ((f: Frame) => void)[]) => (pageAt(360, presses).html.match(/role="dialog"/g) ?? []).length;
    expect(drawers([])).toBe(0);
    expect(pageAt(360).html).not.toContain("the list");
    expect(drawers([toggle])).toBe(1);
    // The rail and the list share the one drawer, over the page.
    expect(pageAt(360, [toggle]).html).toContain("the railthe list");
    expect(drawers([toggle, toggle])).toBe(0);
    expect(drawers([toggle, close])).toBe(0);
    expect(pageAt(841).html).not.toContain('role="dialog"');
    expect(pageAt(841).html).toContain("the list");
  });

  it("opens the same page whatever layout this browser had saved", () => {
    const read = new Set<string>();
    const open = (kept: Record<string, string>) => {
      vi.stubGlobal("localStorage", { getItem: (key: string) => (read.add(key), kept[key] ?? null), setItem: () => {} });
      return renderToStaticMarkup(createElement(App));
    };
    const plain = open({});
    expect(plain).toContain('class="ov"');
    for (const mode of ["atlas", "classic", "other"]) for (const layout of ["previous", "overview", "other"]) {
      expect(open({ "am-shell-mode": JSON.stringify(mode), "am-layout": JSON.stringify(layout) })).toBe(plain);
    }
    // What the page does keep is still read.
    expect(read).toContain("am-tab");
    expect(read).not.toContain("am-shell-mode");
    expect(read).not.toContain("am-layout");
  });
});

describe("M1a fixture-only fail-closed isolation", () => {
  it("stays inactive in normal builds even if a fixture query string is present", () => {
    const res = resolveFixtureConfig({});
    expect(res.active).toBe(false);
    expect(res.error).toBeNull();
    expect(res.store).toBeNull();

    const withQuery = resolveFixtureConfig({ search: "?fixture=default" });
    expect(withQuery.active).toBe(false);
    expect(withQuery.store).toBeNull();
  });

  it("fails closed when fixture mode is requested with missing or unknown dataset", () => {
    const missingEnv = resolveFixtureConfig({ envFixtureMode: "1", envDataset: "" });
    expect(missingEnv.active).toBe(true);
    expect(missingEnv.store).toBeNull();
    expect(missingEnv.error).toMatch(/failed closed/i);

    const unknownQuery = resolveFixtureConfig({ envFixtureMode: "1", envDataset: "default", search: "?fixture=does-not-exist" });
    expect(unknownQuery.active).toBe(true);
    expect(unknownQuery.store).toBeNull();
    expect(unknownQuery.error).toMatch(/failed closed/i);

    const emptyQuery = resolveFixtureConfig({ envFixtureMode: "1", envDataset: "default", search: "?fixture=" });
    expect(emptyQuery.active).toBe(true);
    expect(emptyQuery.store).toBeNull();
    expect(emptyQuery.error).toMatch(/failed closed/i);
  });

  it("blocks all api.ts calls with zero live fetch when fixture mode failed closed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    setRuntimeFixtureForTest(resolveFixtureConfig({ envFixtureMode: "1", envDataset: "missing" }));

    await expect(readTimeline(24)).rejects.toThrow(/failed closed/i);
    await expect(patchIdea("idea-1", { status: "done" })).rejects.toThrow(/failed closed/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("loads all four required synthetic scenarios and captures writes in memory with zero live fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const dataset = loadFixtureDataset("default");
    expect(dataset).not.toBeNull();
    expect(validateFixtureDataset(dataset)).toBe(true);

    // Verify scenario coverage: ordinary, pending, done-with-open-descendant, 30-leaf wide map
    const wsIds = (dataset!.snapshot.workstreams ?? []).map((w) => w.id);
    expect(wsIds).toEqual(["ws-ordinary", "ws-pending", "ws-done-desc", "ws-wide-30"]);
    const wideIdeas = (dataset!.snapshot.ideas ?? []).filter((i) => i.workstreamId === "ws-wide-30");
    const wideLeaves = wideIdeas.filter((i) => i.parentId !== null);
    expect(wideLeaves.length).toBe(30);

    const store = new FixtureStore(dataset!);
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const snapshots: number[] = [];
    const unsub = store.subscribe((s) => snapshots.push(s.generatedAt));

    await resolveIdea("idea-pend-new", true, "new");
    await createIdea("ws-ordinary", "Captured in-memory idea");
    await createWorkstream("Fixture Temp Workstream", null);
    const tl = await readTimeline(24);

    unsub();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(Object.keys(tl.events).length).toBeGreaterThan(0);
    expect(store.capturedWrites.map((w) => `${w.method} ${w.path}`)).toEqual([
      "POST /api/ideas/idea-pend-new/resolve",
      "POST /api/ideas",
      "POST /api/workstreams",
    ]);
    expect(snapshots.length).toBeGreaterThanOrEqual(4);

    // Push refresh updates generatedAt without dropping in-memory state.
    const beforeTs = store.getSnapshot().generatedAt;
    const after = store.pushRefresh();
    expect(after.generatedAt).toBeGreaterThanOrEqual(beforeTs);
    expect(after.ideas?.find((i) => i.id === "idea-pend-new")?.pending).toBeNull();
  });

  it("keeps vite.fixture.config.ts isolated from dist/web and live port 7777 proxy", () => {
    const cfg = fixtureViteConfig as {
      build?: { outDir?: string };
      server?: { host?: string; proxy?: unknown };
      preview?: { host?: string; proxy?: unknown };
      define?: Record<string, string>;
    };
    expect(cfg.build?.outDir).toBe("../dist-fixture/web");
    expect(cfg.define?.["import.meta.env.VITE_FIXTURE_MODE"]).toBe(JSON.stringify("1"));
    expect(cfg.server?.host).toBe("127.0.0.1");
    expect(cfg.server?.proxy).toBeUndefined();
    expect(cfg.preview?.proxy).toBeUndefined();
  });
});
