// Runs one hook at a time without a page: a new state runs it again, and unmounting it runs its cleanups.
// Use: const hooks = await vi.hoisted(() => import("./hookRuntime.ts")); then mock "react" with hooks.over(real).

interface Slot { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void }
export interface Mounted<T> { now: T; render: () => void; unmount: () => void }

let slots: Slot[] = [], at = 0, effects: (() => void)[] = [], again = () => {};
const same = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) => a !== undefined && b !== undefined && b.every((d, i) => Object.is(d, a[i]));
const slot = (first: () => Slot): Slot => (slots[at] ??= first(), slots[at++]!);

const own = {
  useState(initial: unknown) {
    const mine = slot(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial })), run = again;
    return [mine.value, (next: unknown) => {
      const value = typeof next === "function" ? (next as (v: unknown) => unknown)(mine.value) : next;
      if (Object.is(value, mine.value)) return;
      mine.value = value;
      run();
    }];
  },
  useRef: (initial: unknown) => slot(() => ({ value: { current: initial } })).value,
  useCallback(fn: unknown, deps: readonly unknown[]) {
    const mine = slot(() => ({}));
    if (!same(mine.deps, deps)) Object.assign(mine, { value: fn, deps });
    return mine.value;
  },
  useEffect(run: () => (() => void) | void, deps?: readonly unknown[]) {
    const mine = slot(() => ({}));
    if (same(mine.deps, deps)) return;
    mine.deps = deps ?? [];
    effects.push(() => {
      mine.cleanup?.();
      mine.cleanup = run();
    });
  },
};
export const over = (real: object): object => ({ ...real, ...own });

export function mount<T>(use: () => T): Mounted<T> {
  const mine: Slot[] = [];
  let on = true;
  const box: Mounted<T> = {
    now: undefined as T,
    render() {
      if (!on) return;
      [slots, at, effects, again] = [mine, 0, [], box.render];
      box.now = use();
      const due = effects;
      for (const effect of due) effect();
    },
    unmount() {
      if (!on) return;
      on = false;
      for (const s of mine) s.cleanup?.();
    },
  };
  box.render();
  return box;
}
