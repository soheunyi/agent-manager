// Runtime regression tests for useSnapshot's EventSource reconnect behavior when applyWireFrame
// returns null (omitted triage revision mismatch or missing baseline), plus stale-source and unmount guards.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionTriageSnapshot, SessionAttentionView, Snapshot } from "../shared/types.ts";
import { TRIAGE_OMITTED_KEY, type WireFrame } from "../shared/wireFrame.ts";
import { setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | undefined;
}

interface PendingEffect {
  slot: number;
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
}

interface HookInstance<R> {
  hook: () => R;
  hooks: unknown[];
  effects: Map<number, EffectRecord>;
  mounted: boolean;
  rendering: boolean;
  flushingEffects: boolean;
  dirty: boolean;
  postUnmountUpdates: number;
  result: R;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (next === undefined || prev === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

const hookRuntime = vi.hoisted(() => {
  let active: HookInstance<unknown> | null = null;
  let hookIndex = 0;
  let pendingEffects: PendingEffect[] = [];

  function runCommit<R>(inst: HookInstance<R>): void {
    let passes = 0;
    do {
      if (!inst.mounted) return;
      if (++passes > 50) throw new Error("Exceeded maximum re-render passes in hook harness");
      inst.dirty = false;
      const prevActive = active;
      const prevIndex = hookIndex;
      const prevPending = pendingEffects;
      active = inst as HookInstance<unknown>;
      hookIndex = 0;
      pendingEffects = [];
      inst.rendering = true;
      try {
        inst.result = inst.hook();
      } finally {
        inst.rendering = false;
        active = prevActive;
        hookIndex = prevIndex;
      }
      const toRun = pendingEffects;
      pendingEffects = prevPending;
      inst.flushingEffects = true;
      try {
        for (const eff of toRun) {
          inst.effects.get(eff.slot)?.cleanup?.();
        }
        for (const eff of toRun) {
          const ret = eff.create();
          inst.effects.set(eff.slot, {
            deps: eff.deps,
            cleanup: typeof ret === "function" ? ret : undefined,
          });
        }
      } finally {
        inst.flushingEffects = false;
      }
    } while (inst.dirty && inst.mounted);
  }

  return {
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const inst = active;
      if (!inst) throw new Error("useState called outside render");
      const slot = hookIndex++;
      if (!(slot in inst.hooks)) {
        inst.hooks[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        if (!inst.mounted) {
          inst.postUnmountUpdates++;
          return;
        }
        const prev = inst.hooks[slot] as T;
        const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
        if (Object.is(prev, resolved)) return;
        inst.hooks[slot] = resolved;
        if (inst.rendering || inst.flushingEffects) {
          inst.dirty = true;
        } else {
          runCommit(inst);
        }
      };
      return [inst.hooks[slot] as T, setState];
    },
    useRef<T>(initial: T): { current: T } {
      const inst = active;
      if (!inst) throw new Error("useRef called outside render");
      const slot = hookIndex++;
      if (!(slot in inst.hooks)) {
        inst.hooks[slot] = { current: initial };
      }
      return inst.hooks[slot] as { current: T };
    },
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
      const inst = active;
      if (!inst) throw new Error("useMemo called outside render");
      const slot = hookIndex++;
      const prev = inst.hooks[slot] as { value: T; deps: readonly unknown[] } | undefined;
      if (prev && !depsChanged(prev.deps, deps)) return prev.value;
      const value = factory();
      inst.hooks[slot] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]): T {
      const inst = active;
      if (!inst) throw new Error("useCallback called outside render");
      const slot = hookIndex++;
      const prev = inst.hooks[slot] as { fn: T; deps: readonly unknown[] } | undefined;
      if (prev && !depsChanged(prev.deps, deps)) return prev.fn;
      inst.hooks[slot] = { fn, deps };
      return fn;
    },
    useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
      const inst = active;
      if (!inst) throw new Error("useEffect called outside render");
      const slot = hookIndex++;
      const prev = inst.effects.get(slot);
      if (!prev || depsChanged(prev.deps, deps)) {
        pendingEffects.push({ slot, create, deps });
      }
    },
    mountHook<R>(hook: () => R) {
      const inst: HookInstance<R> = {
        hook,
        hooks: [],
        effects: new Map(),
        mounted: true,
        rendering: false,
        flushingEffects: false,
        dirty: false,
        postUnmountUpdates: 0,
        result: undefined as unknown as R,
      };
      runCommit(inst);
      return {
        get current() {
          return inst.result;
        },
        get postUnmountUpdates() {
          return inst.postUnmountUpdates;
        },
        unmount() {
          if (!inst.mounted) return;
          inst.mounted = false;
          for (const eff of inst.effects.values()) {
            eff.cleanup?.();
          }
          inst.effects.clear();
        },
      };
    },
  };
});

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: hookRuntime.useState,
    useRef: hookRuntime.useRef,
    useMemo: hookRuntime.useMemo,
    useCallback: hookRuntime.useCallback,
    useEffect: hookRuntime.useEffect,
  };
});

import { useSnapshot } from "../web/src/App.tsx";

const NOW = 1_800_000_000_000;

function makeTriage(revision: string): AttentionTriageSnapshot {
  const s: SessionAttentionView = {
    sessionId: `codex:${revision}`,
    agentKey: "codex-app:a",
    coverage: "indexed",
    unreadCount: 1,
    hasNew: false,
    state: "unread",
    latestAssistantSeq: 1,
    latestAssistantUid: null,
    humanSeenSeq: 0,
    freshnessAt: NOW,
    turnInProgress: false,
  };
  return {
    revision,
    lastIndexedAt: NOW,
    indexing: false,
    byAgentKey: { "codex-app:a": s },
    bySessionId: { [s.sessionId]: s },
    totalUnread: 1,
    totalNew: 0,
  };
}

function makeFullFrame(revision: string, generatedAt = NOW): string {
  const snap = {
    generatedAt,
    agents: [],
    triage: makeTriage(revision),
  } as unknown as Snapshot;
  return JSON.stringify(snap);
}

function makeOmittedFrame(omittedRevision: string, generatedAt = NOW): string {
  const frame = {
    generatedAt,
    agents: [],
    [TRIAGE_OMITTED_KEY]: omittedRevision,
  } as unknown as WireFrame;
  return JSON.stringify(frame);
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static emitErrorOnClose = false;

  readonly url: string;
  closed = false;
  closeCount = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent<string>) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.closeCount++;
    if (FakeEventSource.emitErrorOnClose) {
      this.onerror?.({} as Event);
    }
  }

  emitOpen(): void {
    this.onopen?.({} as Event);
  }

  emitMessage(data: string): void {
    this.onmessage?.({ data } as MessageEvent<string>);
  }

  emitError(): void {
    this.onerror?.({} as Event);
  }
}

describe("useSnapshot EventSource reconnect on null wire frame", () => {
  const origWindow = globalThis.window;
  const origSessionStorage = globalThis.sessionStorage;
  const origEventSource = globalThis.EventSource;
  const origBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    FakeEventSource.instances = [];
    FakeEventSource.emitErrorOnClose = false;
    setRuntimeFixtureForTest({ active: false, error: null, store: null });

    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    };
    let href = "http://127.0.0.1:7777/?token=tok-1";
    const fakeWindow = {
      location: {
        get href() {
          return href;
        },
        get search() {
          return new URL(href).search;
        },
      },
      history: {
        replaceState: (_data: unknown, _unused: string, nextUrl: string) => {
          href = nextUrl;
        },
      },
    };

    Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: fakeStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, "EventSource", { value: FakeEventSource, configurable: true, writable: true });
    Object.defineProperty(globalThis, "BroadcastChannel", { value: undefined, configurable: true, writable: true });
  });

  afterEach(() => {
    setRuntimeFixtureForTest(null);
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: origSessionStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, "EventSource", { value: origEventSource, configurable: true, writable: true });
    Object.defineProperty(globalThis, "BroadcastChannel", { value: origBroadcastChannel, configurable: true, writable: true });
  });

  it("closes and reconnects EventSource when applyWireFrame returns null on revision mismatch, then applies the fresh full frame", () => {
    const mounted = hookRuntime.mountHook(useSnapshot);

    expect(FakeEventSource.instances).toHaveLength(1);
    const es1 = FakeEventSource.instances[0]!;
    expect(es1.url).toBe("/api/events?token=tok-1&triageDelta=1&snapshotDelta=1");
    expect(mounted.current.conn).toBe("connecting");

    // First full frame establishes baseline revision "r1".
    es1.emitOpen();
    es1.emitMessage(makeFullFrame("r1", NOW));
    expect(mounted.current.conn).toBe("live");
    expect(mounted.current.streamEpoch).toBe(0);
    expect(mounted.current.snapshot?.triage?.revision).toBe("r1");

    // Matching omission frame reuses triage without reconnecting.
    es1.emitMessage(makeOmittedFrame("r1", NOW + 10));
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(es1.closed).toBe(false);
    expect(mounted.current.streamEpoch).toBe(0);
    expect(mounted.current.snapshot?.generatedAt).toBe(NOW + 10);
    expect(mounted.current.snapshot?.triage?.revision).toBe("r1");

    // Mismatched omission frame -> applyWireFrame returns null -> close es1 and reconnect es2.
    es1.emitMessage(makeOmittedFrame("r9", NOW + 20));
    expect(es1.closed).toBe(true);
    expect(es1.closeCount).toBe(1);
    expect(FakeEventSource.instances).toHaveLength(2);

    const es2 = FakeEventSource.instances[1]!;
    expect(es2.url).toBe("/api/events?token=tok-1&triageDelta=1&snapshotDelta=1");
    expect(es2.closed).toBe(false);
    // Previous valid snapshot stays displayed until the replacement full frame arrives.
    expect(mounted.current.snapshot?.triage?.revision).toBe("r1");

    // Fresh complete frame on the reconnected EventSource updates the page and advances streamEpoch.
    es2.emitOpen();
    es2.emitMessage(makeFullFrame("r9", NOW + 30));
    expect(mounted.current.conn).toBe("live");
    expect(mounted.current.streamEpoch).toBe(1);
    expect(mounted.current.snapshot?.triage?.revision).toBe("r9");
    expect(mounted.current.snapshot?.generatedAt).toBe(NOW + 30);

    // Stream outage (onerror) followed by same-revision reconnect also advances streamEpoch.
    es2.emitError();
    expect(mounted.current.conn).toBe("lost");
    es2.emitOpen();
    es2.emitMessage(makeFullFrame("r9", NOW + 40));
    expect(mounted.current.conn).toBe("live");
    expect(mounted.current.streamEpoch).toBe(2);
    expect(mounted.current.snapshot?.triage?.revision).toBe("r9");

    mounted.unmount();
    expect(es2.closed).toBe(true);
  });

  it("closes and reconnects when an omission frame arrives before any baseline snapshot exists", () => {
    const mounted = hookRuntime.mountHook(useSnapshot);

    expect(FakeEventSource.instances).toHaveLength(1);
    const es1 = FakeEventSource.instances[0]!;
    es1.emitOpen();

    // No previous snapshot yet -> applyWireFrame returns null -> must close and reconnect.
    es1.emitMessage(makeOmittedFrame("r1", NOW));
    expect(es1.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(mounted.current.snapshot).toBeNull();

    const es2 = FakeEventSource.instances[1]!;
    es2.emitMessage(makeFullFrame("r1", NOW + 5));
    expect(mounted.current.snapshot?.triage?.revision).toBe("r1");
    expect(mounted.current.conn).toBe("live");

    mounted.unmount();
    expect(es2.closed).toBe(true);
  });

  it("ignores stale events from a closed EventSource after reconnect (including synchronous onerror on close)", () => {
    FakeEventSource.emitErrorOnClose = true;
    const mounted = hookRuntime.mountHook(useSnapshot);

    const es1 = FakeEventSource.instances[0]!;
    es1.emitOpen();
    es1.emitMessage(makeFullFrame("r1", NOW));

    // Reconnect triggers es1.close() which synchronously fires es1.onerror; conn must not flip to "lost".
    es1.emitMessage(makeOmittedFrame("r2", NOW + 1));
    expect(es1.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(mounted.current.conn).toBe("live");

    const es2 = FakeEventSource.instances[1]!;
    es2.emitOpen();
    es2.emitMessage(makeFullFrame("r2", NOW + 2));
    expect(mounted.current.snapshot?.triage?.revision).toBe("r2");

    // Late error and late messages on stale es1 must not close es2, open es3, or revert snapshot/conn.
    es1.emitError();
    es1.emitMessage(makeFullFrame("r-stale", NOW + 3));
    es1.emitMessage(makeOmittedFrame("r-bad", NOW + 4));

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(es2.closed).toBe(false);
    expect(mounted.current.conn).toBe("live");
    expect(mounted.current.snapshot?.triage?.revision).toBe("r2");

    mounted.unmount();
    expect(es2.closed).toBe(true);
  });

  it("closes the active EventSource on unmount and suppresses late reconnects or state updates", () => {
    const mounted = hookRuntime.mountHook(useSnapshot);

    const es1 = FakeEventSource.instances[0]!;
    es1.emitOpen();
    es1.emitMessage(makeFullFrame("r1", NOW));

    mounted.unmount();
    expect(es1.closed).toBe(true);

    // Late messages (both null-returning omission and normal frame) and error after unmount must be no-ops.
    es1.emitMessage(makeOmittedFrame("r9", NOW + 1));
    es1.emitMessage(makeFullFrame("r9", NOW + 2));
    es1.emitError();

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(mounted.postUnmountUpdates).toBe(0);
  });
});
