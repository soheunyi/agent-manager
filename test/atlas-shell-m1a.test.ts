import { afterEach, describe, expect, it, vi } from "vitest";
import fixtureViteConfig from "../vite.fixture.config.ts";
import {
  FixtureStore,
  resolveFixtureConfig,
  setRuntimeFixtureForTest,
  validateFixtureDataset,
} from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";
import {
  isNarrowViewport,
  isShellMode,
  nextNarrowSurface,
  resolveEffectiveShellMode,
  resolveInspectorMode,
} from "../web/src/shellLayout.ts";
import {
  createIdea,
  createWorkstream,
  getAdvisoryBoard,
  patchIdea,
  readTimeline,
  resolveIdea,
} from "../web/src/api.ts";

afterEach(() => {
  setRuntimeFixtureForTest(null);
  vi.restoreAllMocks();
});

describe("M1a center-width-aware inspector & narrow surface layout", () => {
  it("picks docked-wide, docked, overlay, and sheet from available center width", () => {
    expect(resolveInspectorMode(1050, 1440)).toBe("docked-wide");
    expect(resolveInspectorMode(820, 1440)).toBe("docked");
    // A 3-column laptop viewport (1120-1280px) whose center column is <780px must overlay rather than crush the map.
    expect(resolveInspectorMode(640, 1180)).toBe("overlay");
    expect(resolveInspectorMode(520, 960)).toBe("overlay");
    // Narrow containers or phone viewports use a dedicated full-width sheet.
    expect(resolveInspectorMode(480, 960)).toBe("sheet");
    expect(resolveInspectorMode(600, 640)).toBe("sheet");
    expect(resolveInspectorMode(340, 360)).toBe("sheet");
  });

  it("enforces at most one active detail surface on narrow viewports", () => {
    expect(isNarrowViewport(360)).toBe(true);
    expect(isNarrowViewport(840)).toBe(true);
    expect(isNarrowViewport(841)).toBe(false);
    expect(nextNarrowSurface("none", "nav")).toBe("nav");
    expect(nextNarrowSurface("nav", "activity")).toBe("activity");
    expect(nextNarrowSurface("activity", "activity")).toBe("none");
    expect(nextNarrowSurface("inspector", "nav")).toBe("nav");
  });

  it("validates shell mode values and forces Classic outside fixture mode", () => {
    expect(isShellMode("atlas")).toBe(true);
    expect(isShellMode("classic")).toBe(true);
    expect(isShellMode("other")).toBe(false);
    // Normal build must stay Classic even when localStorage previously saved "atlas".
    expect(resolveEffectiveShellMode("atlas", false)).toBe("classic");
    expect(resolveEffectiveShellMode("classic", false)).toBe("classic");
    // Fixture mode respects the stored Atlas/Classic preference.
    expect(resolveEffectiveShellMode("atlas", true)).toBe("atlas");
    expect(resolveEffectiveShellMode("classic", true)).toBe("classic");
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
    const board = await getAdvisoryBoard("ws-ordinary");
    const tl = await readTimeline(24);

    unsub();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(board.seats.length).toBeGreaterThan(0);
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
