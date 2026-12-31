// Logs stay out of the way until there are any, but never while it is not known. Timeline and Phone access are one step
// further from the rail. scripts/verify-quiet-menus-browser.mjs goes through the same in a browser.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExperimentLogSourceView } from "../shared/types.ts";

/** Runs one hook: a new state runs it again, and effects run after each time. */
const hooks = vi.hoisted(() => {
  interface Slot { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void }
  let slots: Slot[] = [], at = 0, effects: (() => void)[] = [], on = false, again = () => {};
  const same = (a: readonly unknown[] | undefined, b: readonly unknown[]) => a !== undefined && b.every((d, i) => Object.is(d, a[i]));
  const slot = (first: () => Slot): Slot => (slots[at] ??= first(), slots[at++]!);
  return {
    active: () => on,
    useState(initial: unknown) {
      const mine = slot(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial })), run = again;
      return [mine.value, (next: unknown) => {
        mine.value = next;
        run();
      }];
    },
    useRef: (initial: unknown) => slot(() => ({ value: { current: initial } })).value,
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (!same(mine.deps, deps)) Object.assign(mine, { value: fn, deps });
      return mine.value;
    },
    useEffect(run: () => (() => void) | void, deps: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (same(mine.deps, deps)) return;
      mine.deps = deps;
      effects.push(() => {
        mine.cleanup?.();
        mine.cleanup = run();
      });
    },
    mount<T>(use: (visit: string | null) => T) {
      const own: Slot[] = [];
      const box: { now: T; visit: string | null; render: (visit?: string | null) => void; leave: () => void } = { now: null as T, visit: null, render(visit = box.visit) {
        box.visit = visit;
        [slots, at, effects, on, again] = [own, 0, [], true, () => box.render()];
        box.now = use(visit);
        on = false;
        for (const effect of effects) effect();
      }, leave: () => own.forEach((s) => s.cleanup?.()) };
      box.render();
      return box;
    },
  };
});
vi.mock("react", async () => {
  const real = await vi.importActual<Record<string, unknown>>("react");
  const either = (name: "useState" | "useRef" | "useCallback" | "useEffect") => (...args: unknown[]) =>
    ((hooks.active() ? hooks[name] : real[name]) as (...a: unknown[]) => unknown)(...args);
  return { ...real, useState: either("useState"), useRef: either("useRef"), useCallback: either("useCallback"), useEffect: either("useEffect") };
});
const list = vi.hoisted(() => vi.fn());
vi.mock("../web/src/api.ts", async () => ({ ...(await vi.importActual<object>("../web/src/api.ts")), listExperimentLogs: list }));

import { Rail, type Section } from "../web/src/overview/Sidebar.tsx";
import { mayHaveLogs, useLogSources } from "../web/src/useLogSources.ts";

const source = (id: string, ideaId: string | null): ExperimentLogSourceView => ({
  sourceId: id, workstreamId: "ws", ideaId, hostId: "local", rootId: "runs", relPath: `${id}.log`, kind: "text", label: id, createdAt: 0, updatedAt: 0, createdBy: "user",
});
/** An answer of the server that arrives when the test says so. */
function answers() {
  const open: { ok: (sources: ExperimentLogSourceView[]) => Promise<void>; fail: () => Promise<void> }[] = [];
  const settle = () => new Promise<void>((r) => setTimeout(r));
  list.mockImplementation(() => new Promise((resolve, reject) => open.push({
    ok: (sources) => (resolve({ sources }), settle()),
    fail: () => (reject(new Error("no answer")), settle()),
  })));
  return open;
}

describe("where logs are shown", () => {
  it("shows them for a project with any log, and for the agent a log belongs to", () => {
    const sources = [source("a", "one"), source("b", null)];
    expect(mayHaveLogs(sources)).toBe(true);
    expect(mayHaveLogs(sources, "one")).toBe(true);
    expect(mayHaveLogs(sources, "two")).toBe(false);
    expect(mayHaveLogs([])).toBe(false);
  });

  it("shows them while it is not known whether there are any", () => {
    expect(mayHaveLogs(null)).toBe(true);
    expect(mayHaveLogs(null, "one")).toBe(true);
  });
});

describe("what is known of a project's logs", () => {
  beforeEach(() => {
    list.mockReset();
  });

  it("does not know before the first answer, nor after a failed one", async () => {
    const open = answers(), page = hooks.mount((visit) => useLogSources("p1", visit));
    expect(page.now.sources).toBeNull();
    await open[0]!.ok([]);
    expect(page.now.sources).toEqual([]);
    page.render("an agent");
    expect(page.now.sources).toEqual([]);
    await open[1]!.fail();
    expect(page.now.sources).toBeNull();
  });

  it("keeps what the panel has just registered when an older answer arrives after it", async () => {
    const open = answers(), page = hooks.mount((visit) => useLogSources("p2", visit));
    page.now.onSources([source("new", null)]);
    await open[0]!.ok([]);
    expect(page.now.sources).toHaveLength(1);
  });

  it("keeps what the panel has just read when an older request fails after it", async () => {
    const open = answers(), page = hooks.mount((visit) => useLogSources("p3", visit));
    page.now.onSources([]);
    await open[0]!.fail();
    expect(page.now.sources).toEqual([]);
  });

  it("starts from the last answer when a project is opened again, and asks again", async () => {
    const open = answers(), first = hooks.mount((visit) => useLogSources("p4", visit));
    await open[0]!.ok([source("a", null)]);
    first.leave();
    const second = hooks.mount((visit) => useLogSources("p4", visit));
    expect(second.now.sources).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(hooks.mount((visit) => useLogSources("p5", visit)).now.sources).toBeNull();
  });
});

describe("the rail", () => {
  const rail = (section: Section) => renderToStaticMarkup(createElement(Rail, { section, onSection: () => {}, home: { label: "Go to Main", onGo: () => {} }, alert: null, waiting: 0 }));
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*class="ov-rail-btn[^>]*>/g)].map(([tag]) => `${/aria-label="([^"]*)"/.exec(tag)![1]!.replace("&amp;", "&")}${/aria-current/.test(tag) ? "*" : ""}`);

  it("names the pages that are used often, and Settings", () => {
    expect(buttons(rail("workstreams"))).toEqual(["Projects*", "Search & Triage", "All sessions", "Settings"]);
    expect(buttons(rail("phone"))).toEqual(["Projects", "Search & Triage", "All sessions", "Settings*"]);
  });

  it("marks All sessions while its Timeline is open", () => {
    expect(buttons(rail("timeline"))).toEqual(["Projects", "Search & Triage", "All sessions*", "Settings"]);
  });
});
