// One press of Escape with several things open.
// scripts/verify-escape-browser.mjs goes through the same with real clicks and keys.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = await vi.hoisted(() => import("./hookRuntime.ts"));
vi.mock("react", async () => hooks.over(await vi.importActual<object>("react")));

import { useEscape } from "../web/src/useEscape.ts";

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
