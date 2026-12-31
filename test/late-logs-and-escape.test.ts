// Answers about logs that arrive in the wrong order, and one press of Escape with several things open.
// scripts/verify-late-logs-escape-browser.mjs goes through the same with real clicks and keys.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExperimentLogSourceView } from "../shared/types.ts";

const hooks = await vi.hoisted(() => import("./hookRuntime.ts"));
vi.mock("react", async () => hooks.over(await vi.importActual<object>("react")));
const list = vi.hoisted(() => vi.fn());
vi.mock("../web/src/api.ts", async () => ({ ...(await vi.importActual<object>("../web/src/api.ts")), listExperimentLogs: list }));

import { useEscape } from "../web/src/useEscape.ts";
import { readLogs, useKnownLogs, useLogSources } from "../web/src/useLogSources.ts";

const source = (id: string): ExperimentLogSourceView => ({
  sourceId: id, workstreamId: "ws", ideaId: null, hostId: "local", rootId: "runs", relPath: `${id}.log`, kind: "text", label: id, createdAt: 0, updatedAt: 0, createdBy: "user",
});
const settled = () => new Promise<void>((r) => setTimeout(r));
/** The open questions, in the order they were asked. Each is answered when the test says so. */
function questions() {
  const open: { answer: (...ids: string[]) => Promise<void>; fail: () => Promise<void> }[] = [];
  list.mockImplementation(() => new Promise((resolve, reject) => open.push({
    answer: (...ids) => (resolve({ sources: ids.map(source) }), settled()),
    fail: () => (reject(new Error("no answer")), settled()),
  })));
  return open;
}
const names = (sources: readonly ExperimentLogSourceView[] | null) => sources?.map((s) => s.sourceId) ?? null;

describe("answers about logs in the wrong order", () => {
  let project = "", n = 0;
  beforeEach(() => {
    list.mockReset();
    project = `project-${++n}`;
  });
  const ask = () => void readLogs(project).catch(() => {});

  it("keeps the answer to the later question", async () => {
    const open = questions(), page = hooks.mount(() => useLogSources(project, null));
    ask();
    await open[1]!.answer("new");
    await open[0]!.answer();
    expect(names(page.now.sources)).toEqual(["new"]);
  });

  it("keeps the later answer when an earlier question fails after it", async () => {
    const open = questions(), page = hooks.mount(() => useLogSources(project, null));
    ask();
    await open[1]!.answer();
    await open[0]!.fail();
    expect(names(page.now.sources)).toEqual([]);
  });

  it("takes the later answer when the earlier one came first", async () => {
    const open = questions(), page = hooks.mount(() => useLogSources(project, null));
    ask();
    await open[0]!.answer("old");
    expect(names(page.now.sources)).toEqual(["old"]);
    await open[1]!.answer("old", "new");
    expect(names(page.now.sources)).toEqual(["old", "new"]);
  });

  it("does not take back a new or removed log for a question asked before it", async () => {
    const open = questions(), page = hooks.mount(() => useLogSources(project, null));
    await open[0]!.answer("a");
    ask();
    page.now.onSources((now) => now && [...now, source("b")]);
    await open[1]!.answer("a");
    expect(names(page.now.sources)).toEqual(["a", "b"]);
    ask();
    page.now.onSources((now) => now && now.filter((s) => s.sourceId !== "a"));
    await open[2]!.answer("a", "b");
    expect(names(page.now.sources)).toEqual(["b"]);
    ask();
    await open[3]!.answer("b", "c");
    expect(names(page.now.sources)).toEqual(["b", "c"]);
  });

  it("tells the page that is open now what a closed panel has just registered", async () => {
    const open = questions(), panel = hooks.mount(() => useKnownLogs(project)), before = hooks.mount(() => useLogSources(project, null));
    await open[0]!.answer();
    panel.unmount();
    before.unmount();
    const page = hooks.mount(() => useLogSources(project, null));
    panel.now.onSources((now) => now && [...now, source("late")]);
    await open[1]!.answer();
    expect(names(page.now.sources)).toEqual(["late"]);
  });

  it("keeps projects apart", async () => {
    const open = questions(), page = hooks.mount(() => useLogSources(project, null)), other = hooks.mount(() => useLogSources(`${project}-other`, null));
    await open[1]!.answer("theirs");
    expect(page.now.sources).toBeNull();
    await open[0]!.answer();
    expect(names(other.now.sources)).toEqual(["theirs"]);
  });
});

describe("one press of Escape", () => {
  let press: (more?: { used?: boolean; key?: string; isComposing?: boolean }) => void, listeners = 0;
  const open: { unmount: () => void }[] = [];
  const layer = (close: () => void, page = false) => {
    const mounted = hooks.mount(() => useEscape(true, close, page));
    open.push(mounted);
    return mounted;
  };
  beforeEach(() => {
    const target = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: (...a: Parameters<EventTarget["addEventListener"]>) => (listeners++, target.addEventListener(...a)),
      removeEventListener: (...a: Parameters<EventTarget["removeEventListener"]>) => (listeners--, target.removeEventListener(...a)),
    });
    press = ({ used = false, ...more }: { used?: boolean; key?: string; isComposing?: boolean } = {}) => {
      const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape", isComposing: false }, more);
      if (used) event.preventDefault();
      target.dispatchEvent(event);
    };
  });
  afterEach(() => {
    for (const l of open.splice(0)) l.unmount();
    vi.unstubAllGlobals();
  });

  it("closes what opened last, then what is under it, and the page only when nothing covers it", () => {
    const map = vi.fn(), drawer = vi.fn(), sheet = vi.fn();
    layer(map, true);
    const under = layer(drawer), top = layer(sheet);
    press();
    expect([sheet, drawer, map].map((f) => f.mock.calls.length)).toEqual([1, 0, 0]);
    top.unmount();
    press();
    expect([sheet, drawer, map].map((f) => f.mock.calls.length)).toEqual([1, 1, 0]);
    under.unmount();
    press();
    expect([sheet, drawer, map].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("leaves the page under what is open, also when the page came later", () => {
    const map = vi.fn(), sheet = vi.fn();
    layer(sheet);
    layer(map, true);
    press();
    expect(sheet).toHaveBeenCalledOnce();
    expect(map).not.toHaveBeenCalled();
  });

  it("does nothing while a composition ends, for other keys, or when something used the key", () => {
    const close = vi.fn();
    layer(close);
    press({ isComposing: true });
    press({ key: "a" });
    press({ used: true });
    expect(close).not.toHaveBeenCalled();
  });

  it("calls what the page shows now, and stops listening when nothing is open", () => {
    let close = vi.fn();
    const first = close, mounted = layer(() => close());
    close = vi.fn();
    mounted.render();
    press();
    expect([first.mock.calls.length, close.mock.calls.length]).toEqual([0, 1]);
    expect(listeners).toBe(1);
    mounted.unmount();
    expect(listeners).toBe(0);
  });
});
