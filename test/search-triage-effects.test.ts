// Runtime regression tests for SearchTriageView's "All sessions" lazy-fetch effects:
// pending timer cancellation on scope exit and unmount, immediate refetch on return,
// and in-flight response/error suppression after scope exit, unmount, or superseding fetches.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { slimTriageForWire } from "../server/snapshotWire.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { handleTranscriptRoute } from "../server/transcriptRoutes.ts";
import type { AgentView, AttentionTriageSnapshot, SessionAttentionView, WorkstreamView } from "../shared/types.ts";
import { setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { TRIAGE_REFETCH_MIN_MS } from "../web/src/latestOnly.ts";

interface EffectRecord {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | undefined;
}

interface PendingEffect {
  slot: number;
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
}

interface HarnessInstance<P> {
  Component: (props: P) => ReactNode;
  props: P;
  hooks: unknown[];
  effects: Map<number, EffectRecord>;
  mounted: boolean;
  rendering: boolean;
  flushingEffects: boolean;
  dirty: boolean;
  postUnmountUpdates: number;
  tree: ReactNode;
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
  let active: HarnessInstance<unknown> | null = null;
  let hookIndex = 0;
  let pendingEffects: PendingEffect[] = [];

  function runCommit<P>(inst: HarnessInstance<P>): void {
    let passes = 0;
    do {
      if (!inst.mounted) return;
      if (++passes > 50) throw new Error("Exceeded maximum re-render passes in hook harness");
      inst.dirty = false;
      const prevActive = active;
      const prevIndex = hookIndex;
      const prevPending = pendingEffects;
      active = inst as HarnessInstance<unknown>;
      hookIndex = 0;
      pendingEffects = [];
      inst.rendering = true;
      try {
        inst.tree = inst.Component(inst.props);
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
    mount<P>(Component: (props: P) => ReactNode, initialProps: P) {
      const inst: HarnessInstance<P> = {
        Component,
        props: initialProps,
        hooks: [],
        effects: new Map(),
        mounted: true,
        rendering: false,
        flushingEffects: false,
        dirty: false,
        postUnmountUpdates: 0,
        tree: null,
      };
      runCommit(inst);
      return {
        get tree() {
          return inst.tree;
        },
        get postUnmountUpdates() {
          return inst.postUnmountUpdates;
        },
        rerender(nextProps: P) {
          inst.props = nextProps;
          runCommit(inst);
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

import { SearchTriageView, type SearchTriageViewProps } from "../web/src/SearchTriage.tsx";

const NOW = 1_800_000_000_000;

function sess(
  sessionId: string,
  state: "unread" | "new" | "clear",
  over: Partial<SessionAttentionView> = {},
): SessionAttentionView {
  return {
    sessionId,
    agentKey: null,
    coverage: "indexed",
    unreadCount: state === "unread" ? 1 : 0,
    hasNew: state === "new",
    state,
    latestAssistantSeq: 1,
    latestAssistantUid: null,
    humanSeenSeq: 0,
    freshnessAt: NOW,
    turnInProgress: false,
    ...over,
  };
}

function makeFullTriage(revision: string, extraSessionIds: string[] = []): AttentionTriageSnapshot {
  const linked = sess("codex:idea-a", "unread", { agentKey: "codex-app:a" });
  const sessions: SessionAttentionView[] = [
    linked,
    sess("codex:orphan-clear", "clear"),
    ...extraSessionIds.map((id) => sess(id, "clear")),
  ];
  return {
    revision,
    lastIndexedAt: NOW,
    indexing: false,
    byAgentKey: { "codex-app:a": linked },
    bySessionId: Object.fromEntries(sessions.map((x) => [x.sessionId, x])),
    totalUnread: 1,
    totalNew: 0,
  };
}

const AGENTS: AgentView[] = [
  {
    id: "id-a",
    key: "codex-app:a",
    source: "codex-app",
    kind: "codex",
    title: "Idea chat A",
    status: "idle",
    projects: [],
    lastActivityAt: NOW,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
  },
];

const WORKSTREAMS: WorkstreamView[] = [{ id: "ws", name: "ws", mainId: "id-a", threadIds: ["id-a"] }];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isElement(node: ReactNode): node is ReactElement<Record<string, unknown>> {
  return typeof node === "object" && node !== null && "type" in node && "props" in node;
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isElement(node)) return null;
  if (predicate(node)) return node;
  return findElement(node.props.children as ReactNode, predicate);
}

function collectText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isElement(node)) return collectText(node.props.children as ReactNode);
  return "";
}

function setAllSessionsCheckbox(tree: ReactNode, checked: boolean): void {
  const input = findElement(tree, (el) => el.type === "input" && el.props.type === "checkbox");
  expect(input).not.toBeNull();
  const onChange = input!.props.onChange as (e: { target: { checked: boolean } }) => void;
  onChange({ target: { checked } });
}

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as unknown as Response;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("SearchTriageView runtime effects", () => {
  const originalFetch = globalThis.fetch;
  let pendingTriageCalls: Array<Deferred<Response>>;
  let fetchUrls: string[];
  let fetchBodies: Array<string | undefined>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    setRuntimeFixtureForTest({ active: false, error: null, store: null });
    pendingTriageCalls = [];
    fetchUrls = [];
    fetchBodies = [];
    globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchUrls.push(url);
      fetchBodies.push(typeof init?.body === "string" ? init.body : undefined);
      const d = deferred<Response>();
      pendingTriageCalls.push(d);
      return d.promise;
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    setRuntimeFixtureForTest(null);
  });

  function makeProps(triage: AttentionTriageSnapshot, flash: (msg: string, bad?: boolean) => void): SearchTriageViewProps {
    return {
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage,
      now: NOW,
      flash,
    };
  }

  it("cancels a pending throttled refetch timer when leaving All sessions", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1");
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    expect(fetchUrls).toEqual([]);
    expect(collectText(mounted.tree)).toContain("Main and persistent agents (1)");
    expect(collectText(mounted.tree)).not.toContain("codex:orphan-clear");

    // Enter "All sessions": immediate fetch (delay 0).
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toEqual(["/api/triage"]);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    expect(collectText(mounted.tree)).toContain("Indexed sessions (2)");
    expect(collectText(mounted.tree)).toContain("codex:orphan-clear");

    // Revision changes within TRIAGE_REFETCH_MIN_MS: arms a throttled refetch timer.
    vi.advanceTimersByTime(1000);
    const fullR2 = makeFullTriage("r2", ["codex:orphan-r2"]);
    mounted.rerender(makeProps(slimTriageForWire(fullR2), flash));
    expect(fetchUrls).toHaveLength(1);

    // Leave "All sessions" before the throttled timer expires.
    vi.advanceTimersByTime(500);
    setAllSessionsCheckbox(mounted.tree, false);
    expect(collectText(mounted.tree)).toContain("Main and persistent agents (1)");
    expect(collectText(mounted.tree)).not.toContain("codex:orphan-clear");

    // Advance well past the throttle window: stale timer must NOT fire.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS * 2);
    await flushMicrotasks();

    expect(fetchUrls).toEqual(["/api/triage"]);
    expect(flash).not.toHaveBeenCalled();
    expect(collectText(mounted.tree)).toContain("Main and persistent agents (1)");
    expect(collectText(mounted.tree)).not.toContain("codex:orphan-r2");

    mounted.unmount();
  });

  it("allows an immediate refetch on All sessions -> Ideas -> All sessions return", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1");
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Initial enter -> fetch #1 completes.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    // Revision bump arms throttled refetch timer (4000ms remaining).
    vi.advanceTimersByTime(1000);
    const fullR2 = makeFullTriage("r2", ["codex:orphan-r2"]);
    mounted.rerender(makeProps(slimTriageForWire(fullR2), flash));
    expect(fetchUrls).toHaveLength(1);

    // Toggle off and immediately back on before the old throttle window expires.
    vi.advanceTimersByTime(500);
    setAllSessionsCheckbox(mounted.tree, false);
    setAllSessionsCheckbox(mounted.tree, true);

    // Must refetch immediately (0ms delay), not stall behind the old 3500ms timer.
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(2);

    pendingTriageCalls[1]!.resolve(jsonResponse(fullR2));
    await flushMicrotasks();

    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:orphan-r2");
    expect(flash).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it("ignores late responses and late errors from in-flight requests after leaving All sessions", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1");
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Start in-flight fetch #1, then leave "All sessions" before it settles.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);
    setAllSessionsCheckbox(mounted.tree, false);

    // Late resolution must not apply full triage rows.
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("Main and persistent agents (1)");
    expect(collectText(mounted.tree)).not.toContain("codex:orphan-clear");

    // Start in-flight fetch #2, leave "All sessions", then reject late: flash must NOT be called.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(2);
    setAllSessionsCheckbox(mounted.tree, false);

    pendingTriageCalls[1]!.reject(new Error("stale triage failure"));
    await flushMicrotasks();
    expect(flash).not.toHaveBeenCalled();

    // Start in-flight fetch #3, toggle off -> on, and ensure stale #3 cannot overwrite before #4 lands.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(3);
    setAllSessionsCheckbox(mounted.tree, false);
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(4);

    pendingTriageCalls[2]!.resolve(jsonResponse(makeFullTriage("r-stale", ["codex:stale-only"])));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).not.toContain("codex:stale-only");

    pendingTriageCalls[3]!.resolve(jsonResponse(makeFullTriage("r-fresh", ["codex:fresh-only"])));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("codex:fresh-only");
    expect(flash).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it("cancels pending timers and in-flight requests on unmount without late updates or error flashes", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1");

    // Case 1: unmount while an in-flight readTriage() later rejects.
    const m1 = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));
    setAllSessionsCheckbox(m1.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);
    m1.unmount();

    pendingTriageCalls[0]!.reject(new Error("late unmount rejection"));
    await flushMicrotasks();
    expect(flash).not.toHaveBeenCalled();
    expect(m1.postUnmountUpdates).toBe(0);

    // Case 2: unmount while an in-flight readTriage() later resolves.
    const m2 = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));
    setAllSessionsCheckbox(m2.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(2);
    m2.unmount();

    pendingTriageCalls[1]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(flash).not.toHaveBeenCalled();
    expect(m2.postUnmountUpdates).toBe(0);

    // Case 3: unmount while a throttled refetch timer is armed.
    const m3 = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));
    setAllSessionsCheckbox(m3.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(3);
    pendingTriageCalls[2]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    vi.advanceTimersByTime(1000);
    m3.rerender(makeProps(slimTriageForWire(makeFullTriage("r2")), flash));
    m3.unmount();

    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS * 2);
    await flushMicrotasks();
    expect(fetchUrls).toHaveLength(3);
    expect(flash).not.toHaveBeenCalled();
    expect(m3.postUnmountUpdates).toBe(0);
  });

  it("suppresses stale resolutions and rejections when a newer All sessions fetch succeeds first", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1", ["codex:only-r1"]);
    const fullR2 = makeFullTriage("r2", ["codex:only-r2"]);
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Fetch #1 starts and stays in flight.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);

    // After the throttle interval elapses, a revision bump starts fetch #2 while #1 is still pending.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    mounted.rerender(makeProps(slimTriageForWire(fullR2), flash));
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(2);

    // Fetch #2 lands first.
    pendingTriageCalls[1]!.resolve(jsonResponse(fullR2));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("codex:only-r2");

    // Stale fetch #1 rejects later: must not flash an error or disturb r2.
    pendingTriageCalls[0]!.reject(new Error("late failure from r1"));
    await flushMicrotasks();
    expect(flash).not.toHaveBeenCalled();
    expect(collectText(mounted.tree)).toContain("codex:only-r2");
    expect(collectText(mounted.tree)).not.toContain("codex:only-r1");

    mounted.unmount();
  });

  it("recovers omitted All sessions rows after a transient 503 failure even while the live revision stays fixed", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1", ["codex:orphan-recover"]);
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Enter "All sessions": initial fetch starts immediately and returns a retryable 503.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toEqual(["/api/triage"]);
    pendingTriageCalls[0]!.resolve(jsonResponse({ error: "transcript cache temporarily busy; retry shortly" }, false, 503));
    await flushMicrotasks();

    expect(flash).toHaveBeenCalledTimes(1);
    expect(flash).toHaveBeenCalledWith("transcript cache temporarily busy; retry shortly", true);
    expect(collectText(mounted.tree)).not.toContain("codex:orphan-clear");
    expect(collectText(mounted.tree)).not.toContain("codex:orphan-recover");

    // Live revision stays fixed ("r1") and "All sessions" stays selected: retry runs after the throttle interval.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS - 1);
    expect(fetchUrls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(fetchUrls).toHaveLength(2);

    // Server recovers on retry: omitted rows are restored without any revision change.
    pendingTriageCalls[1]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:orphan-clear");
    expect(collectText(mounted.tree)).toContain("codex:orphan-recover");
    expect(flash).toHaveBeenCalledTimes(1);

    mounted.unmount();
  });

  it("backs off across consecutive failures without repeating flash and cancels pending retries on scope exit or unmount", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1", ["codex:orphan-after-backoff"]);
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Failure #1 (503) flashes once and schedules retry after 5s.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    pendingTriageCalls[0]!.resolve(jsonResponse({ error: "busy 1" }, false, 503));
    await flushMicrotasks();
    expect(flash).toHaveBeenCalledTimes(1);

    // Failure #2 (503) does not spam flash and backs off to 10s.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse({ error: "busy 2" }, false, 503));
    await flushMicrotasks();
    expect(flash).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS * 2 - 1);
    expect(fetchUrls).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(fetchUrls).toHaveLength(3);

    // Retry #3 succeeds and restores omitted rows.
    pendingTriageCalls[2]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("codex:orphan-after-backoff");

    // Next revision fails and arms a retry timer; leaving "All sessions" must cancel that retry timer.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    mounted.rerender(makeProps(slimTriageForWire(makeFullTriage("r2")), flash));
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(4);
    pendingTriageCalls[3]!.resolve(jsonResponse({ error: "busy 3" }, false, 503));
    await flushMicrotasks();
    expect(flash).toHaveBeenCalledTimes(2);

    setAllSessionsCheckbox(mounted.tree, false);
    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(fetchUrls).toHaveLength(4);

    // Re-entering and unmounting with a pending retry timer must also cancel retries cleanly.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(5);
    pendingTriageCalls[4]!.resolve(jsonResponse({ error: "busy 4" }, false, 503));
    await flushMicrotasks();
    mounted.unmount();

    vi.advanceTimersByTime(60_000);
    await flushMicrotasks();
    expect(fetchUrls).toHaveLength(5);
    expect(mounted.postUnmountUpdates).toBe(0);
  });

  it("keeps a newly indexed orphan introduced by SSE alone visible when it clears before the next full fetch", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1");
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Enter "All sessions" and finish initial fetch (does NOT contain "codex:sse-new").
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("Indexed sessions (2)");
    expect(collectText(mounted.tree)).not.toContain("codex:sse-new");

    // SSE r2 introduces "codex:sse-new" as unread while refetch is throttled.
    vi.advanceTimersByTime(1000);
    const sseR2 = makeFullTriage("r2");
    sseR2.bySessionId["codex:sse-new"] = sess("codex:sse-new", "unread");
    sseR2.totalUnread = 2;
    mounted.rerender(makeProps(slimTriageForWire(sseR2), flash));
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:sse-new");

    // Before the throttled fetch completes, "codex:sse-new" is marked read -> slim SSE r3 omits it.
    vi.advanceTimersByTime(500);
    const sseR3 = makeFullTriage("r3");
    sseR3.bySessionId["codex:sse-new"] = sess("codex:sse-new", "clear");
    const slimR3 = slimTriageForWire(sseR3);
    expect(slimR3.bySessionId["codex:sse-new"]).toBeUndefined();
    mounted.rerender(makeProps(slimR3, flash));

    // Row introduced by SSE alone must stay visible in All sessions, even if the refetch fails with 503.
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:sse-new");

    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse({ error: "busy" }, false, 503));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:sse-new");

    mounted.unmount();
  });

  it("refreshes cached orphan freshness and list order when a background-task notification updates an omitted Claude orphan", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-triage-orphan-"));
    try {
      const reg = new Registry(path.join(dir, "registry.db"));
      const codexDir = path.join(dir, "codex");
      const claudeDir = path.join(dir, "claude");
      fs.mkdirSync(codexDir, { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });

      const tOlder = Date.parse("2026-12-05T10:00:02Z");
      const tNewer = Date.parse("2026-12-05T10:05:02Z");
      const tNotif = Date.parse("2026-12-05T10:10:00Z");
      const tSeen = Date.parse("2026-12-05T11:00:00Z");
      const tNow = Date.parse("2026-12-05T12:00:00Z");

      const claudeLine = (uuid: string, sessionId: string, role: "user" | "assistant", text: string, ts: string) =>
        JSON.stringify({
          type: role,
          uuid,
          sessionId,
          timestamp: ts,
          message: { role, content: text },
        });

      const olderFile = path.join(claudeDir, "orphan-older.jsonl");
      const newerFile = path.join(claudeDir, "orphan-newer.jsonl");
      fs.writeFileSync(
        olderFile,
        [
          claudeLine("u1", "orphan-older", "user", "Run job", "2026-12-05T10:00:01Z"),
          claudeLine("a1", "orphan-older", "assistant", "Done", "2026-12-05T10:00:02Z"),
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        newerFile,
        [
          claudeLine("u2", "orphan-newer", "user", "Check build", "2026-12-05T10:05:01Z"),
          claudeLine("a2", "orphan-newer", "assistant", "Passed", "2026-12-05T10:05:02Z"),
        ].join("\n") + "\n",
      );

      const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => tNow });
      await indexer.scanOnce();
      // Mark older orphan read ahead of tNotif so effectiveSeenAt stays fixed when the notification arrives.
      reg.transcripts.markRead(
        [{ sessionId: "claude:orphan-older", displayedHighWaterSeq: 2, markSeenNew: true, seenAt: tSeen }],
        tSeen,
      );

      const full1 = reg.transcripts.triageSnapshot([], { now: tNow });
      expect(full1.bySessionId["claude:orphan-older"]!.freshnessAt).toBe(tOlder);
      expect(full1.bySessionId["claude:orphan-newer"]!.freshnessAt).toBe(tNewer);

      const flash = vi.fn();
      const mounted = hookRuntime.mount(SearchTriageView, {
        workstreams: [],
        ideas: [],
        agents: [],
        triage: slimTriageForWire(full1),
        now: tNow,
        flash,
      });

      setAllSessionsCheckbox(mounted.tree, true);
      vi.advanceTimersByTime(0);
      expect(fetchUrls).toHaveLength(1);
      pendingTriageCalls[0]!.resolve(jsonResponse(full1));
      await flushMicrotasks();

      const textBefore = collectText(mounted.tree);
      expect(textBefore.indexOf("claude:orphan-newer")).toBeLessThan(textBefore.indexOf("claude:orphan-older"));

      // Append a Claude background-task notification to the clear, unlinked older orphan.
      fs.appendFileSync(
        olderFile,
        claudeLine(
          "u3",
          "orphan-older",
          "user",
          "<task-notification>Background task completed</task-notification>",
          "2026-12-05T10:10:00Z",
        ) + "\n",
      );
      await indexer.scanOnce();
      const full2 = reg.transcripts.triageSnapshot([], { now: tNow });
      const slim2 = slimTriageForWire(full2);

      // Still clear, idle, and omitted from slim SSE, yet its freshnessAt and revision advanced.
      expect(full2.bySessionId["claude:orphan-older"]!.state).toBe("clear");
      expect(full2.bySessionId["claude:orphan-older"]!.turnInProgress).toBe(false);
      expect(full2.bySessionId["claude:orphan-older"]!.freshnessAt).toBe(tNotif);
      expect(slim2.bySessionId["claude:orphan-older"]).toBeUndefined();
      expect(full2.revision).not.toBe(full1.revision);

      // Slim SSE delivers the new revision -> throttled refetch runs -> list re-sorts older orphan first.
      mounted.rerender({
        workstreams: [],
        ideas: [],
        agents: [],
        triage: slim2,
        now: tNow,
        flash,
      });
      vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
      expect(fetchUrls).toHaveLength(2);
      pendingTriageCalls[1]!.resolve(jsonResponse(full2));
      await flushMicrotasks();

      const textAfter = collectText(mounted.tree);
      expect(textAfter.indexOf("claude:orphan-older")).toBeLessThan(textAfter.indexOf("claude:orphan-newer"));
      expect(flash).not.toHaveBeenCalled();

      mounted.unmount();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains a cleared SSE-only session when a delayed GET captured before it appeared resolves", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1"); // has codex:idea-a and codex:orphan-clear (no codex:sse-new)
    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    // Enter "All sessions": GET #1 starts at t=0 and stays in flight (captured r1 on the server).
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);

    // While GET #1 is still pending, SSE r2 introduces codex:sse-new (unread).
    vi.advanceTimersByTime(1000);
    const fullR2 = makeFullTriage("r2");
    fullR2.bySessionId["codex:sse-new"] = sess("codex:sse-new", "unread");
    fullR2.totalUnread = 2;
    mounted.rerender(makeProps(slimTriageForWire(fullR2), flash));
    expect(collectText(mounted.tree)).toContain("codex:sse-new");

    // Still before GET #1 resolves, codex:sse-new clears and slim SSE r3 omits it.
    vi.advanceTimersByTime(500);
    const fullR3 = makeFullTriage("r3");
    fullR3.bySessionId["codex:sse-new"] = sess("codex:sse-new", "clear");
    const slimR3 = slimTriageForWire(fullR3);
    expect(slimR3.bySessionId["codex:sse-new"]).toBeUndefined();
    mounted.rerender(makeProps(slimR3, flash));
    expect(collectText(mounted.tree)).toContain("codex:sse-new");

    // Delayed GET #1 (captured at r1 without codex:sse-new) now resolves successfully!
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    // Must NOT wipe codex:sse-new or drop the Indexed sessions count (3 = idea-a, orphan-clear, sse-new).
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:orphan-clear");
    expect(collectText(mounted.tree)).toContain("codex:sse-new");

    // Subsequent throttled GET #2 for r3 resolves authoritatively and keeps all 3 rows.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse(fullR3));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:sse-new");
    expect(flash).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it("keeps updated timestamps and sort order when an already-cached orphan goes Working -> idle before refetch succeeds", async () => {
    const flash = vi.fn();
    const tOld = NOW - 600_000;
    const tMid = NOW - 300_000;
    const tNew = NOW - 20_000;

    const makeTwoOrphans = (revision: string, aOver: Partial<SessionAttentionView>): AttentionTriageSnapshot => ({
      revision,
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: {},
      bySessionId: {
        "codex:orphan-a": sess("codex:orphan-a", "clear", {
          freshnessAt: tOld,
          latestTurnAt: tOld,
          turnInProgress: false,
          ...aOver,
        }),
        "codex:orphan-b": sess("codex:orphan-b", "clear", {
          freshnessAt: tMid,
          latestTurnAt: tMid,
          turnInProgress: false,
        }),
      },
      totalUnread: 0,
      totalNew: 0,
    });

    const fullR1 = makeTwoOrphans("r1", {});
    const mounted = hookRuntime.mount(SearchTriageView, {
      workstreams: [],
      ideas: [],
      agents: [],
      triage: slimTriageForWire(fullR1),
      now: NOW,
      flash,
    });

    // Initial All sessions load: orphan-b (tMid) sorts ahead of orphan-a (tOld).
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    const textR1 = collectText(mounted.tree);
    expect(textR1.indexOf("codex:orphan-b")).toBeLessThan(textR1.indexOf("codex:orphan-a"));

    // SSE r2: already-cached orphan-a becomes Working with newer activity timestamps (tNew > tMid).
    vi.advanceTimersByTime(1000);
    const slimR2 = slimTriageForWire(
      makeTwoOrphans("r2", { freshnessAt: tNew, latestTurnAt: tNew, turnInProgress: true }),
    );
    expect(slimR2.bySessionId["codex:orphan-a"]).toBeDefined();
    mounted.rerender({
      workstreams: [],
      ideas: [],
      agents: [],
      triage: slimR2,
      now: NOW,
      flash,
    });
    const textR2 = collectText(mounted.tree);
    expect(textR2.indexOf("codex:orphan-a")).toBeLessThan(textR2.indexOf("codex:orphan-b"));

    // SSE r3: orphan-a finishes/expires -> clear + idle -> omitted from slim SSE.
    vi.advanceTimersByTime(500);
    const slimR3 = slimTriageForWire(
      makeTwoOrphans("r3", { freshnessAt: tNew, latestTurnAt: tNew, turnInProgress: false }),
    );
    expect(slimR3.bySessionId["codex:orphan-a"]).toBeUndefined();
    mounted.rerender({
      workstreams: [],
      ideas: [],
      agents: [],
      triage: slimR3,
      now: NOW,
      flash,
    });

    // While refetch is pending: orphan-a must be idle (not working), keep tNew tooltip, and stay sorted before orphan-b.
    const rowA = findElement(
      mounted.tree,
      (el) => el.type === "li" && el.key === "codex:orphan-a",
    );
    expect(rowA?.props.className).toBe("triage-session-item state-idle");
    const dotA = findElement(rowA, (el) => typeof el.type === "function" && "dot" in el.props);
    expect((dotA?.props.dot as { status: string; at: number | null; tooltip: string }).status).toBe("idle");
    expect((dotA?.props.dot as { status: string; at: number | null; tooltip: string }).at).toBe(tNew);

    const textR3 = collectText(mounted.tree);
    expect(textR3.indexOf("codex:orphan-a")).toBeLessThan(textR3.indexOf("codex:orphan-b"));

    // Even if the throttled refetch fails with 503, the idle order and tNew metadata must not roll back to tOld.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse({ error: "busy" }, false, 503));
    await flushMicrotasks();

    const textAfter503 = collectText(mounted.tree);
    expect(textAfter503.indexOf("codex:orphan-a")).toBeLessThan(textAfter503.indexOf("codex:orphan-b"));
    const rowAAfter503 = findElement(
      mounted.tree,
      (el) => el.type === "li" && el.key === "codex:orphan-a",
    );
    const dotAAfter503 = findElement(rowAAfter503, (el) => typeof el.type === "function" && "dot" in el.props);
    expect((dotAAfter503?.props.dot as { status: string; at: number | null }).at).toBe(tNew);

    mounted.unmount();
  });

  it("removes a session rebuilt out of the store even when an unrelated Herdr session has remembered focus causing GET/SSE revision mismatch", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-triage-herdr-evict-"));
    try {
      const reg = new Registry(path.join(dir, "registry.db"));
      const codexDir = path.join(dir, "codex");
      const claudeDir = path.join(dir, "claude");
      fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });

      const codexFile = (threadId: string) =>
        [
          JSON.stringify({ type: "session_meta", timestamp: "2026-12-05T10:00:00Z", payload: { id: threadId, cwd: "/tmp/p" } }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-05T10:00:01Z",
            payload: { type: "item_completed", item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "hi" }] } },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: "2026-12-05T10:00:02Z",
            payload: { type: "item_completed", item: { id: "a1", type: "agentMessage", content: [{ type: "text", text: "ok" }] } },
          }),
        ].join("\n") + "\n";

      const herdrPath = path.join(codexDir, "2026", "12", "05", "rollout-herdr.jsonl");
      const keepPath = path.join(codexDir, "2026", "12", "05", "rollout-keep.jsonl");
      const removePath = path.join(codexDir, "2026", "12", "05", "rollout-remove.jsonl");
      fs.writeFileSync(herdrPath, codexFile("herdr-sess"));
      fs.writeFileSync(keepPath, codexFile("orphan-keep"));
      fs.writeFileSync(removePath, codexFile("orphan-remove"));

      const tNow = Date.parse("2026-12-05T12:00:00Z");
      const tFocus = Date.parse("2026-12-05T11:30:00Z");
      const herdrAgent: AgentView = {
        id: "id-herdr",
        key: "herdr:pane-1",
        source: "herdr",
        kind: "codex",
        title: "Herdr worker",
        status: "idle",
        projects: [],
        lastActivityAt: tFocus,
        role: "unassigned",
        roleNote: "",
        parentKey: null,
        parentSource: null,
        herdr: {
          paneId: "pane-1",
          workspaceId: "w1",
          tabId: "workers",
          name: "Herdr worker",
          agentSession: "herdr-sess",
          focused: false,
        },
      };
      const herdrFocusedAtByAgentKey = new Map<string, number>([["herdr:pane-1", tFocus]]);

      const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => tNow });
      await indexer.scanOnce();

      // Call the real GET /api/triage route handler (omits herdrFocusedAtByAgentKey, matching server/transcriptRoutes.ts:94).
      const readRouteTriage = async (): Promise<AttentionTriageSnapshot> => {
        let statusCode = 0;
        let payload: unknown = null;
        const fakeReq = { method: "GET", url: "/api/triage" } as unknown as http.IncomingMessage;
        const fakeRes = {} as unknown as http.ServerResponse;
        const handled = await handleTranscriptRoute(
          {
            store: reg.transcripts,
            indexer,
            getAgents: () => [herdrAgent],
            refresh: async () => undefined,
            readJson: async () => ({}),
            sendJson: (_res, status, data) => {
              statusCode = status;
              payload = data;
            },
            now: () => tNow,
          },
          fakeReq,
          fakeRes,
          new URL("http://127.0.0.1/api/triage"),
          "GET",
        );
        expect(handled).toBe(true);
        expect(statusCode).toBe(200);
        return payload as AttentionTriageSnapshot;
      };

      const live1 = reg.transcripts.triageSnapshot([herdrAgent], { herdrFocusedAtByAgentKey, now: tNow });
      const fetched1 = await readRouteTriage();
      // Confirm production revision mismatch caused by remembered Herdr focus in SSE vs GET /api/triage.
      expect(live1.revision).not.toBe(fetched1.revision);
      expect(fetched1.bySessionId["codex:orphan-remove"]).toBeDefined();

      const flash = vi.fn();
      const mounted = hookRuntime.mount(SearchTriageView, {
        workstreams: [],
        ideas: [],
        agents: [herdrAgent],
        triage: slimTriageForWire(live1),
        now: tNow,
        flash,
      });

      setAllSessionsCheckbox(mounted.tree, true);
      vi.advanceTimersByTime(0);
      expect(fetchUrls).toHaveLength(1);
      pendingTriageCalls[0]!.resolve(jsonResponse(fetched1));
      await flushMicrotasks();

      expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
      expect(collectText(mounted.tree)).toContain("codex:orphan-keep");
      expect(collectText(mounted.tree)).toContain("codex:orphan-remove");

      // Delete orphan-remove and rebuild the index while the unrelated Herdr session keeps remembered focus.
      fs.unlinkSync(removePath);
      await indexer.rebuildAndScan();

      const live2 = reg.transcripts.triageSnapshot([herdrAgent], { herdrFocusedAtByAgentKey, now: tNow });
      const fetched2 = await readRouteTriage();
      expect(live2.revision).not.toBe(fetched2.revision);
      expect(fetched2.bySessionId["codex:orphan-remove"]).toBeUndefined();
      expect(fetched2.bySessionId["codex:orphan-keep"]).toBeDefined();

      mounted.rerender({
        workstreams: [],
        ideas: [],
        agents: [herdrAgent],
        triage: slimTriageForWire(live2),
        now: tNow,
        flash,
      });
      vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
      expect(fetchUrls).toHaveLength(2);
      pendingTriageCalls[1]!.resolve(jsonResponse(fetched2));
      await flushMicrotasks();

      expect(collectText(mounted.tree)).toContain("Indexed sessions (2)");
      expect(collectText(mounted.tree)).toContain("codex:orphan-keep");
      expect(collectText(mounted.tree)).not.toContain("codex:orphan-remove");
      expect(flash).not.toHaveBeenCalled();

      mounted.unmount();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles delayed stale GET vs newer GET and SSE in both completion orders (older-first and newer-first)", async () => {
    const flash = vi.fn();

    // Order A: delayed GET #1 resolves FIRST while GET #2 is already in flight, then GET #2 resolves SECOND.
    const fullR1 = makeFullTriage("r1", ["codex:to-remove"]);
    const mountedA = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));

    setAllSessionsCheckbox(mountedA.tree, true);
    vi.advanceTimersByTime(0); // starts GET #1 (ticket 1)
    expect(fetchUrls).toHaveLength(1);

    // While GET #1 is in flight, SSE r2 introduces codex:sse-live and SSE r3 clears/omits it.
    vi.advanceTimersByTime(1000);
    const fullR2 = makeFullTriage("r2");
    fullR2.bySessionId["codex:sse-live"] = sess("codex:sse-live", "unread");
    fullR2.totalUnread = 2;
    mountedA.rerender(makeProps(slimTriageForWire(fullR2), flash));

    vi.advanceTimersByTime(500);
    const fullR3 = makeFullTriage("r3");
    fullR3.bySessionId["codex:sse-live"] = sess("codex:sse-live", "clear");
    mountedA.rerender(makeProps(slimTriageForWire(fullR3), flash));

    // Throttle elapses -> GET #2 (ticket 2) starts while GET #1 is still pending.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);

    // Delayed GET #1 (captured at r1 without codex:sse-live) resolves BEFORE GET #2 -> preserves codex:sse-live.
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(collectText(mountedA.tree)).toContain("codex:sse-live");
    expect(collectText(mountedA.tree)).toContain("codex:to-remove");

    // Newer GET #2 resolves without codex:to-remove (and with different revision hash) -> drops codex:to-remove, keeps codex:sse-live.
    const fullR3Get = makeFullTriage("r3-get-mismatch");
    fullR3Get.bySessionId["codex:sse-live"] = sess("codex:sse-live", "clear");
    pendingTriageCalls[1]!.resolve(jsonResponse(fullR3Get));
    await flushMicrotasks();
    expect(collectText(mountedA.tree)).toContain("codex:sse-live");
    expect(collectText(mountedA.tree)).not.toContain("codex:to-remove");
    mountedA.unmount();

    // Order B: newer GET #2 resolves FIRST, then stale GET #1 resolves SECOND -> stale response is dropped.
    const fullB1 = makeFullTriage("b1", ["codex:stale-b1"]);
    const fullB2 = makeFullTriage("b2", ["codex:fresh-b2"]);
    const mountedB = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullB1), flash));

    setAllSessionsCheckbox(mountedB.tree, true);
    vi.advanceTimersByTime(0); // starts GET #3 (index 2)
    expect(fetchUrls).toHaveLength(3);

    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    mountedB.rerender(makeProps(slimTriageForWire(fullB2), flash));
    vi.advanceTimersByTime(0); // starts GET #4 (index 3)
    expect(fetchUrls).toHaveLength(4);

    pendingTriageCalls[3]!.resolve(jsonResponse(fullB2));
    await flushMicrotasks();
    expect(collectText(mountedB.tree)).toContain("codex:fresh-b2");
    expect(collectText(mountedB.tree)).not.toContain("codex:stale-b1");

    // Stale GET #3 resolves late -> must be ignored completely.
    pendingTriageCalls[2]!.resolve(jsonResponse(fullB1));
    await flushMicrotasks();
    expect(collectText(mountedB.tree)).toContain("codex:fresh-b2");
    expect(collectText(mountedB.tree)).not.toContain("codex:stale-b1");
    expect(flash).not.toHaveBeenCalled();

    mountedB.unmount();
  });

  it("displays fetched All sessions rows when live triage is absent on initial load and keeps rows when live triage later disappears", async () => {
    const flash = vi.fn();
    const fullR1 = makeFullTriage("r1");
    const fullR2 = makeFullTriage("r2", ["codex:orphan-recovered"]);

    // Case 1: Initial load with NO live triage (triage: undefined), user selects All sessions, GET succeeds.
    const m1 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, {
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: undefined,
      now: NOW,
      flash,
    });
    setAllSessionsCheckbox(m1.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    expect(collectText(m1.tree)).toContain("Indexed sessions (2)");
    expect(collectText(m1.tree)).toContain("Idea chat A");
    expect(collectText(m1.tree)).toContain("codex:orphan-clear");
    expect(collectText(m1.tree)).not.toContain("No indexed Codex or Claude transcripts yet.");
    m1.unmount();

    // Case 2: Populated All sessions view transitions to a live frame WITHOUT triage (cache busy during refresh).
    const m2 = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));
    setAllSessionsCheckbox(m2.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();
    expect(collectText(m2.tree)).toContain("Indexed sessions (2)");
    expect(collectText(m2.tree)).toContain("codex:orphan-clear");

    // Live SSE frame arrives with triage: undefined -> previously loaded rows stay visible.
    vi.advanceTimersByTime(1000);
    m2.rerender({
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: undefined,
      now: NOW,
      flash,
    });
    expect(collectText(m2.tree)).toContain("Indexed sessions (2)");
    expect(collectText(m2.tree)).toContain("Idea chat A");
    expect(collectText(m2.tree)).toContain("codex:orphan-clear");
    expect(collectText(m2.tree)).not.toContain("No indexed Codex or Claude transcripts yet.");

    // A subsequent GET /api/triage succeeds while live triage is still undefined -> updates visible rows.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(3);
    pendingTriageCalls[2]!.resolve(jsonResponse(fullR2));
    await flushMicrotasks();
    expect(collectText(m2.tree)).toContain("Indexed sessions (3)");
    expect(collectText(m2.tree)).toContain("codex:orphan-recovered");
    expect(flash).not.toHaveBeenCalled();

    m2.unmount();
  });

  it("does not resurrect obsolete Working status when Working -> omitted idle -> missing triage frames arrive while GET is pending, 503, or delayed", async () => {
    const flash = vi.fn();
    const workingFull: AttentionTriageSnapshot = {
      revision: "r1",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: {},
      bySessionId: {
        "codex:orphan-work": sess("codex:orphan-work", "clear", { turnInProgress: true, freshnessAt: NOW - 5_000 }),
      },
      totalUnread: 0,
      totalNew: 0,
    };
    const idleSlim = slimTriageForWire({
      ...workingFull,
      revision: "r2",
      bySessionId: {
        "codex:orphan-work": sess("codex:orphan-work", "clear", { turnInProgress: false, freshnessAt: NOW - 5_000 }),
      },
    });
    expect(idleSlim.bySessionId["codex:orphan-work"]).toBeUndefined();

    // Case A: initial GET loaded Working -> SSE omits after idle -> frame without triage arrives while refetch is pending and returns 503.
    const m1 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, {
      workstreams: [],
      ideas: [],
      agents: [],
      triage: slimTriageForWire(workingFull),
      now: NOW,
      flash,
    });
    setAllSessionsCheckbox(m1.tree, true);
    vi.advanceTimersByTime(0);
    pendingTriageCalls[0]!.resolve(jsonResponse(workingFull));
    await flushMicrotasks();

    const rowWorking = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:orphan-work");
    expect(rowWorking?.props.className).toBe("triage-session-item state-working");

    // Frame 2: slim SSE omits codex:orphan-work after it goes idle.
    vi.advanceTimersByTime(1000);
    m1.rerender({ workstreams: [], ideas: [], agents: [], triage: idleSlim, now: NOW, flash });
    const rowIdle = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:orphan-work");
    expect(rowIdle?.props.className).toBe("triage-session-item state-idle");

    // Frame 3: SSE frame arrives without triage (triage: undefined) before GET #2 runs.
    vi.advanceTimersByTime(500);
    m1.rerender({ workstreams: [], ideas: [], agents: [], triage: undefined, now: NOW, flash });
    const rowNoTriage = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:orphan-work");
    expect(rowNoTriage?.props.className).toBe("triage-session-item state-idle");

    // Refetch GET #2 fires and returns 503: must STILL remain state-idle (never resurrect Working).
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse({ error: "busy" }, false, 503));
    await flushMicrotasks();
    const rowAfter503 = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:orphan-work");
    expect(rowAfter503?.props.className).toBe("triage-session-item state-idle");
    m1.unmount();

    // Case B: delayed GET captured while Working resolves AFTER idle omission and missing-triage frame.
    const m2 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, {
      workstreams: [],
      ideas: [],
      agents: [],
      triage: slimTriageForWire(workingFull),
      now: NOW,
      flash,
    });
    setAllSessionsCheckbox(m2.tree, true);
    vi.advanceTimersByTime(0); // GET #3 (index 2) starts while Working
    expect(fetchUrls).toHaveLength(3);

    vi.advanceTimersByTime(500);
    m2.rerender({ workstreams: [], ideas: [], agents: [], triage: idleSlim, now: NOW, flash });
    vi.advanceTimersByTime(500);
    m2.rerender({ workstreams: [], ideas: [], agents: [], triage: undefined, now: NOW, flash });

    // Delayed GET #3 (captured when Working) resolves while live triage is still undefined -> must stay state-idle.
    pendingTriageCalls[2]!.resolve(jsonResponse(workingFull));
    await flushMicrotasks();
    const rowAfterDelayed = findElement(m2.tree, (el) => el.type === "li" && el.key === "codex:orphan-work");
    expect(rowAfterDelayed?.props.className).toBe("triage-session-item state-idle");
    m2.unmount();
  });

  it("clears cached agentKey when an agent switches explicit transcript and the previous transcript drops out of slim SSE", async () => {
    const flash = vi.fn();
    const oldLinked = sess("codex:old-transcript", "clear", {
      agentKey: "codex-app:a",
      unseenAssistant: false,
      freshnessAt: NOW - 60_000,
    });
    const fullR1: AttentionTriageSnapshot = {
      revision: "r1",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: { "codex-app:a": oldLinked },
      bySessionId: { "codex:old-transcript": oldLinked },
      totalUnread: 0,
      totalNew: 0,
    };

    const mounted = hookRuntime.mount(SearchTriageView, makeProps(slimTriageForWire(fullR1), flash));
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullR1));
    await flushMicrotasks();

    // Agent codex-app:a switches verified transcript to codex:new-transcript (Finished/unseen);
    // codex:old-transcript becomes an unlinked clear orphan and drops out of slim SSE while GET #2 is delayed.
    vi.advanceTimersByTime(1000);
    const newLinked = sess("codex:new-transcript", "unread", {
      agentKey: "codex-app:a",
      unseenAssistant: true,
      freshnessAt: NOW,
    });
    const oldUnlinked = sess("codex:old-transcript", "clear", {
      agentKey: null,
      unseenAssistant: false,
      freshnessAt: NOW - 60_000,
    });
    const slimR2 = slimTriageForWire({
      revision: "r2",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: { "codex-app:a": newLinked },
      bySessionId: {
        "codex:new-transcript": newLinked,
        "codex:old-transcript": oldUnlinked,
      },
      totalUnread: 1,
      totalNew: 0,
    });
    expect(slimR2.bySessionId["codex:old-transcript"]).toBeUndefined();
    expect(slimR2.bySessionId["codex:new-transcript"]).toBeDefined();

    mounted.rerender(makeProps(slimR2, flash));

    // Only ONE Finished row (codex:new-transcript); codex:old-transcript must NOT inherit agent title, Finished dot, or Mark read.
    expect(collectText(mounted.tree)).toContain("1 finished");
    expect(collectText(mounted.tree)).toContain("Mark all read (1)");

    const rowNew = findElement(mounted.tree, (el) => el.type === "li" && el.key === "codex:new-transcript");
    const rowOld = findElement(mounted.tree, (el) => el.type === "li" && el.key === "codex:old-transcript");
    expect(rowNew?.props.className).toBe("triage-session-item state-done");
    expect(collectText(rowNew)).toContain("Idea chat A");
    expect(collectText(rowNew)).toContain("Mark read");

    expect(rowOld?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(rowOld)).toContain("codex:old-transcript");
    expect(collectText(rowOld)).not.toContain("Idea chat A");
    expect(collectText(rowOld)).not.toContain("Mark read");

    // Even if a missing-triage frame arrives before GET #2 finishes, codex:old-transcript stays unlinked and idle.
    mounted.rerender({
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: undefined,
      now: NOW,
      flash,
    });
    const rowOldNoLive = findElement(mounted.tree, (el) => el.type === "li" && el.key === "codex:old-transcript");
    expect(rowOldNoLive?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(rowOldNoLive)).not.toContain("Idea chat A");
    expect(collectText(rowOldNoLive)).not.toContain("Mark read");

    mounted.unmount();
  });

  it("revalidates All sessions on stream reconnect at the same revision so a deleted row observed during outage is removed", async () => {
    const flash = vi.fn();
    const baseR1 = makeFullTriage("r1"); // codex:idea-a + codex:orphan-clear
    const outageR2 = makeFullTriage("r2-outage", ["codex:ephemeral"]); // observed via GET during outage
    const slimR1 = slimTriageForWire(baseR1);

    const mounted = hookRuntime.mount(SearchTriageView, {
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: slimR1,
      streamEpoch: 0,
      now: NOW,
      flash,
    });

    // Enter All sessions during an outage: GET #1 observes codex:ephemeral while SSE was stuck on r1.
    setAllSessionsCheckbox(mounted.tree, true);
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(1);
    pendingTriageCalls[0]!.resolve(jsonResponse(outageR2));
    await flushMicrotasks();
    expect(collectText(mounted.tree)).toContain("Indexed sessions (3)");
    expect(collectText(mounted.tree)).toContain("codex:ephemeral");

    // Before the stream reconnects, codex:ephemeral is removed so the server returns to the EXACT same revision "r1".
    // Stream reconnects: liveTriage.revision is still "r1", but streamEpoch increments 0 -> 1.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    mounted.rerender({
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: slimTriageForWire(baseR1),
      streamEpoch: 1,
      now: NOW,
      flash,
    });

    // Reconnect must trigger a revalidation GET even though revision stayed "r1".
    vi.advanceTimersByTime(0);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse(baseR1));
    await flushMicrotasks();

    expect(collectText(mounted.tree)).toContain("Indexed sessions (2)");
    expect(collectText(mounted.tree)).not.toContain("codex:ephemeral");
    expect(flash).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it("keeps a linked chat idle (not green) when marked seen via SSE and live triage then drops before a successful refetch", async () => {
    const flash = vi.fn();
    const unseenLinked = sess("codex:idea-a", "unread", {
      agentKey: "codex-app:a",
      unseenAssistant: true,
      freshnessAt: NOW - 10_000,
    });
    const seenLinked = sess("codex:idea-a", "clear", {
      agentKey: "codex-app:a",
      unseenAssistant: false,
      humanSeenSeq: 1,
      effectiveSeenAt: NOW,
      freshnessAt: NOW - 10_000,
    });
    const fullUnseen: AttentionTriageSnapshot = {
      revision: "r1",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: { "codex-app:a": unseenLinked },
      bySessionId: {
        "codex:idea-a": unseenLinked,
        "codex:orphan-clear": sess("codex:orphan-clear", "clear"),
      },
      totalUnread: 1,
      totalNew: 0,
    };
    const slimSeen = slimTriageForWire({
      ...fullUnseen,
      revision: "r2",
      byAgentKey: { "codex-app:a": seenLinked },
      bySessionId: {
        "codex:idea-a": seenLinked,
        "codex:orphan-clear": sess("codex:orphan-clear", "clear"),
      },
      totalUnread: 0,
    });

    // Case A: GET #1 loaded unseen (green), live SSE marks it seen (still linked), then live triage drops to undefined before GET #2 succeeds (and GET #2 returns 503).
    const m1 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, makeProps(slimTriageForWire(fullUnseen), flash));
    setAllSessionsCheckbox(m1.tree, true);
    vi.advanceTimersByTime(0);
    pendingTriageCalls[0]!.resolve(jsonResponse(fullUnseen));
    await flushMicrotasks();

    expect(collectText(m1.tree)).toContain("1 finished");
    expect(collectText(m1.tree)).toContain("Mark all read (1)");
    const rowBefore = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:idea-a");
    expect(rowBefore?.props.className).toBe("triage-session-item state-done");

    // Live frame marks the linked chat seen (agent remains linked).
    vi.advanceTimersByTime(1000);
    m1.rerender(makeProps(slimSeen, flash));
    expect(collectText(m1.tree)).toContain("0 finished");
    expect(collectText(m1.tree)).toContain("Mark all read (0)");
    const rowSeen = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:idea-a");
    expect(rowSeen?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(rowSeen)).not.toContain("Mark read");

    // Frame without live triage arrives before refetch completes: must NOT turn green or restore finished count / Mark read.
    vi.advanceTimersByTime(500);
    m1.rerender({ workstreams: WORKSTREAMS, ideas: [], agents: AGENTS, triage: undefined, now: NOW, flash });
    expect(collectText(m1.tree)).toContain("0 finished");
    expect(collectText(m1.tree)).toContain("Mark all read (0)");
    const rowNoLive = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:idea-a");
    expect(rowNoLive?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(rowNoLive)).not.toContain("Mark read");

    // Refetch returns 503: stays idle.
    vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
    expect(fetchUrls).toHaveLength(2);
    pendingTriageCalls[1]!.resolve(jsonResponse({ error: "busy" }, false, 503));
    await flushMicrotasks();
    const rowAfter503 = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:idea-a");
    expect(rowAfter503?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(m1.tree)).toContain("0 finished");
    m1.unmount();

    // Case B: delayed GET #3 captured while unseen resolves AFTER live SSE marked seen and live triage dropped to undefined.
    const m2 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, makeProps(slimTriageForWire(fullUnseen), flash));
    setAllSessionsCheckbox(m2.tree, true);
    vi.advanceTimersByTime(0); // GET #3 (index 2) starts while unseen
    expect(fetchUrls).toHaveLength(3);

    vi.advanceTimersByTime(500);
    m2.rerender(makeProps(slimSeen, flash));
    vi.advanceTimersByTime(500);
    m2.rerender({ workstreams: WORKSTREAMS, ideas: [], agents: AGENTS, triage: undefined, now: NOW, flash });

    // Delayed GET #3 resolves with stale unseenAssistant: true in both bySessionId and byAgentKey -> must stay idle.
    pendingTriageCalls[2]!.resolve(jsonResponse(fullUnseen));
    await flushMicrotasks();
    const rowAfterDelayed = findElement(m2.tree, (el) => el.type === "li" && el.key === "codex:idea-a");
    expect(rowAfterDelayed?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(m2.tree)).toContain("0 finished");
    expect(collectText(m2.tree)).toContain("Mark all read (0)");
    expect(collectText(rowAfterDelayed)).not.toContain("Mark read");
    m2.unmount();
  });

  it("keeps dots, counts, and Mark read consistent across unlink and relink when live triage drops before a delayed GET resolves", async () => {
    const flash = vi.fn();
    const oldLinked = sess("codex:old", "unread", {
      agentKey: "codex-app:a",
      unseenAssistant: true,
      freshnessAt: NOW - 60_000,
    });
    const newLinked = sess("codex:new", "unread", {
      agentKey: "codex-app:a",
      unseenAssistant: true,
      freshnessAt: NOW,
    });
    const fullBefore: AttentionTriageSnapshot = {
      revision: "r1",
      lastIndexedAt: NOW - 10_000,
      indexing: false,
      byAgentKey: { "codex-app:a": oldLinked },
      bySessionId: { "codex:old": oldLinked },
      totalUnread: 1,
      totalNew: 0,
    };

    // Case 1 (Relink + live drops + delayed GET captured before relink):
    const mRelink = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, makeProps(slimTriageForWire(fullBefore), flash));
    setAllSessionsCheckbox(mRelink.tree, true);
    vi.advanceTimersByTime(0); // GET #1 starts (captures fullBefore)
    expect(fetchUrls).toHaveLength(1);

    const slimRelink = slimTriageForWire({
      revision: "r2",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: { "codex-app:a": newLinked },
      bySessionId: {
        "codex:new": newLinked,
        "codex:old": sess("codex:old", "clear", { agentKey: null, unseenAssistant: false, freshnessAt: NOW - 60_000 }),
      },
      totalUnread: 1,
      totalNew: 0,
    });
    vi.advanceTimersByTime(500);
    mRelink.rerender(makeProps(slimRelink, flash));
    vi.advanceTimersByTime(500);
    mRelink.rerender({ workstreams: WORKSTREAMS, ideas: [], agents: AGENTS, triage: undefined, now: NOW, flash });

    // Delayed GET #1 resolves with stale oldLinked in byAgentKey & bySessionId while live triage is undefined.
    pendingTriageCalls[0]!.resolve(jsonResponse(fullBefore));
    await flushMicrotasks();

    expect(collectText(mRelink.tree)).toContain("1 finished");
    expect(collectText(mRelink.tree)).toContain("Mark all read (1)");
    const relinkNew = findElement(mRelink.tree, (el) => el.type === "li" && el.key === "codex:new");
    const relinkOld = findElement(mRelink.tree, (el) => el.type === "li" && el.key === "codex:old");
    expect(relinkNew?.props.className).toBe("triage-session-item state-done");
    expect(collectText(relinkNew)).toContain("Idea chat A");
    expect(collectText(relinkNew)).toContain("Mark read");
    expect(relinkOld?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(relinkOld)).toContain("codex:old");
    expect(collectText(relinkOld)).not.toContain("Idea chat A");
    expect(collectText(relinkOld)).not.toContain("Mark read");
    mRelink.unmount();

    // Case 2 (Unlink + live drops + delayed GET captured before unlink):
    const mUnlink = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, makeProps(slimTriageForWire(fullBefore), flash));
    setAllSessionsCheckbox(mUnlink.tree, true);
    vi.advanceTimersByTime(0); // GET #2 (index 1) starts (captures fullBefore)
    expect(fetchUrls).toHaveLength(2);

    const slimUnlink = slimTriageForWire({
      revision: "r3",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: {},
      bySessionId: {
        "codex:old": sess("codex:old", "clear", { agentKey: null, unseenAssistant: false, freshnessAt: NOW - 60_000 }),
      },
      totalUnread: 0,
      totalNew: 0,
    });
    vi.advanceTimersByTime(500);
    mUnlink.rerender(makeProps(slimUnlink, flash));
    vi.advanceTimersByTime(500);
    mUnlink.rerender({ workstreams: WORKSTREAMS, ideas: [], agents: AGENTS, triage: undefined, now: NOW, flash });

    // Delayed GET #2 resolves with stale linked oldLinked while live triage is undefined -> must stay unlinked & idle.
    pendingTriageCalls[1]!.resolve(jsonResponse(fullBefore));
    await flushMicrotasks();

    expect(collectText(mUnlink.tree)).toContain("0 finished");
    expect(collectText(mUnlink.tree)).toContain("Mark all read (0)");
    const unlinkOld = findElement(mUnlink.tree, (el) => el.type === "li" && el.key === "codex:old");
    expect(unlinkOld?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(unlinkOld)).toContain("codex:old");
    expect(collectText(unlinkOld)).not.toContain("Idea chat A");
    expect(collectText(unlinkOld)).not.toContain("Mark read");
    mUnlink.unmount();
  });

  it("does not restore a stale link or wrong Mark read target when All sessions starts with missing triage, sees relink or empty unlink, drops triage, and resolves delayed first GET", async () => {
    const flash = vi.fn();
    const aLinked = sess("codex:A", "unread", {
      agentKey: "codex-app:a",
      unseenAssistant: true,
      hasNew: true,
      latestAssistantSeq: 5,
      freshnessAt: NOW - 60_000,
    });
    const bLinked = sess("codex:B", "unread", {
      agentKey: "codex-app:a",
      unseenAssistant: true,
      latestAssistantSeq: 9,
      freshnessAt: NOW,
    });
    const delayedFirstGet: AttentionTriageSnapshot = {
      revision: "r1",
      lastIndexedAt: NOW - 10_000,
      indexing: false,
      byAgentKey: { "codex-app:a": aLinked },
      bySessionId: { "codex:A": aLinked },
      totalUnread: 1,
      totalNew: 1,
    };

    // Case 1 (Relink after initial missing triage & empty cache):
    const m1 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, {
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: undefined,
      now: NOW,
      flash,
    });
    setAllSessionsCheckbox(m1.tree, true);
    vi.advanceTimersByTime(0); // GET #1 starts while cache is empty and live triage is undefined
    expect(fetchUrls).toHaveLength(1);

    // Authoritative SSE relinks codex-app:a to codex:B, then live triage disappears again.
    const slimRelink = slimTriageForWire({
      revision: "r2",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: { "codex-app:a": bLinked },
      bySessionId: { "codex:B": bLinked },
      totalUnread: 1,
      totalNew: 0,
    });
    vi.advanceTimersByTime(500);
    m1.rerender(makeProps(slimRelink, flash));
    vi.advanceTimersByTime(500);
    m1.rerender({ workstreams: WORKSTREAMS, ideas: [], agents: AGENTS, triage: undefined, now: NOW, flash });

    // Delayed first GET resolves with stale codex:A linked to codex-app:a.
    pendingTriageCalls[0]!.resolve(jsonResponse(delayedFirstGet));
    await flushMicrotasks();

    // Only ONE finished row (codex:B), codex:A is unlinked idle with no Mark read.
    expect(collectText(m1.tree)).toContain("1 finished");
    expect(collectText(m1.tree)).toContain("Mark all read (1)");
    const rowB = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:B");
    const rowA = findElement(m1.tree, (el) => el.type === "li" && el.key === "codex:A");
    expect(rowB?.props.className).toBe("triage-session-item state-done");
    expect(collectText(rowB)).toContain("Idea chat A");
    expect(collectText(rowB)).toContain("Mark read");
    expect(rowA?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(rowA)).toContain("codex:A");
    expect(collectText(rowA)).not.toContain("Idea chat A");
    expect(collectText(rowA)).not.toContain("Mark read");

    // Triggering "Mark all read (1)" must target ONLY codex:B (never codex:A).
    const markAllBtn = findElement(
      m1.tree,
      (el) => el.type === "button" && el.props.className === "triage-mark-btn",
    );
    expect(markAllBtn).not.toBeNull();
    (markAllBtn!.props.onClick as () => void)();
    await flushMicrotasks();
    const markCallIdx = fetchUrls.findIndex((u) => u === "/api/triage/mark-read");
    expect(markCallIdx).toBeGreaterThan(0);
    const markPayload = JSON.parse(fetchBodies[markCallIdx]!) as { items: Array<{ sessionId: string }> };
    expect(markPayload.items.map((x) => x.sessionId)).toEqual(["codex:B"]);
    pendingTriageCalls[markCallIdx]!.resolve(jsonResponse({ updated: 1 }));
    await flushMicrotasks();
    m1.unmount();

    // Case 2 (Authoritative empty unlink snapshot after initial missing triage & empty cache):
    const m2 = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, {
      workstreams: WORKSTREAMS,
      ideas: [],
      agents: AGENTS,
      triage: undefined,
      now: NOW,
      flash,
    });
    setAllSessionsCheckbox(m2.tree, true);
    vi.advanceTimersByTime(0); // starts next GET
    const emptyGetIdx = fetchUrls.length - 1;
    expect(fetchUrls[emptyGetIdx]).toBe("/api/triage");

    const emptyLive: AttentionTriageSnapshot = {
      revision: "r3-empty",
      lastIndexedAt: NOW,
      indexing: false,
      byAgentKey: {},
      bySessionId: {},
      totalUnread: 0,
      totalNew: 0,
    };
    vi.advanceTimersByTime(500);
    m2.rerender(makeProps(emptyLive, flash));
    vi.advanceTimersByTime(500);
    m2.rerender({ workstreams: WORKSTREAMS, ideas: [], agents: AGENTS, triage: undefined, now: NOW, flash });

    // Delayed first GET resolves with stale codex:A linked to codex-app:a -> must stay unlinked & idle.
    pendingTriageCalls[emptyGetIdx]!.resolve(jsonResponse(delayedFirstGet));
    await flushMicrotasks();

    expect(collectText(m2.tree)).toContain("0 finished");
    expect(collectText(m2.tree)).toContain("Mark all read (0)");
    const rowAEmpty = findElement(m2.tree, (el) => el.type === "li" && el.key === "codex:A");
    expect(rowAEmpty?.props.className).toBe("triage-session-item state-idle");
    expect(collectText(rowAEmpty)).toContain("codex:A");
    expect(collectText(rowAEmpty)).not.toContain("Idea chat A");
    expect(collectText(rowAEmpty)).not.toContain("Mark read");
    const markAllEmptyBtn = findElement(
      m2.tree,
      (el) => el.type === "button" && el.props.className === "triage-mark-btn",
    );
    expect(markAllEmptyBtn?.props.disabled).toBe(true);
    m2.unmount();
  });

  it("keeps a finished linked Herdr chat with remembered focus idle when a fresh GET /api/triage starts during missing live triage", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-triage-herdr-focus-route-"));
    try {
      const reg = new Registry(path.join(dir, "registry.db"));
      const codexDir = path.join(dir, "codex");
      const claudeDir = path.join(dir, "claude");
      fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
      fs.mkdirSync(claudeDir, { recursive: true });

      const tUser = Date.parse("2026-12-05T10:00:01Z");
      const tAsst = Date.parse("2026-12-05T10:00:02Z");
      const tFocus = Date.parse("2026-12-05T10:05:00Z");
      const tNow = Date.parse("2026-12-05T10:10:00Z");

      fs.writeFileSync(
        path.join(codexDir, "2026", "12", "05", "rollout-herdr-main.jsonl"),
        [
          JSON.stringify({ type: "session_meta", timestamp: "2026-12-05T10:00:00Z", payload: { id: "herdr-main", cwd: "/tmp/p" } }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(tUser).toISOString(),
            payload: { type: "item_completed", item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] } },
          }),
          JSON.stringify({
            type: "event_msg",
            timestamp: new Date(tAsst).toISOString(),
            payload: { type: "item_completed", item: { id: "a1", type: "agentMessage", content: [{ type: "text", text: "finished" }] } },
          }),
        ].join("\n") + "\n",
      );

      const herdrMain: AgentView = {
        id: "id-herdr-main",
        key: "herdr:pane-main",
        source: "herdr",
        kind: "codex",
        title: "Herdr Main",
        status: "done",
        projects: [],
        lastActivityAt: tAsst,
        role: "user-interface",
        roleNote: "",
        parentKey: null,
        parentSource: null,
        herdr: {
          paneId: "pane-main",
          workspaceId: "w1",
          tabId: "main",
          name: "Herdr Main",
          agentSession: "herdr-main",
          focused: false,
        },
      };
      const ws: WorkstreamView[] = [{ id: "ws", name: "ws", mainId: "id-herdr-main", threadIds: ["id-herdr-main"] }];
      const herdrFocusedAtByAgentKey = new Map<string, number>([["herdr:pane-main", tFocus]]);

      const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir, now: () => tNow });
      await indexer.scanOnce();

      // Exercise the real GET /api/triage route with herdrFocusedAtByAgentKey wired just like server/main.ts:transcriptRouteContext().
      const readRouteTriage = async (): Promise<AttentionTriageSnapshot> => {
        let statusCode = 0;
        let payload: unknown = null;
        const fakeReq = { method: "GET", url: "/api/triage" } as unknown as http.IncomingMessage;
        const fakeRes = {} as unknown as http.ServerResponse;
        const handled = await handleTranscriptRoute(
          {
            store: reg.transcripts,
            indexer,
            getAgents: () => [herdrMain],
            getWorkstreams: () => ws,
            herdrFocusedAtByAgentKey,
            refresh: async () => undefined,
            readJson: async () => ({}),
            sendJson: (_res, status, data) => {
              statusCode = status;
              payload = data;
            },
            now: () => tNow,
          },
          fakeReq,
          fakeRes,
          new URL("http://127.0.0.1/api/triage"),
          "GET",
        );
        expect(handled).toBe(true);
        expect(statusCode).toBe(200);
        return payload as AttentionTriageSnapshot;
      };

      const live = reg.transcripts.triageSnapshot([herdrMain], { herdrFocusedAtByAgentKey, now: tNow });
      const fetched = await readRouteTriage();
      expect(live.byAgentKey["herdr:pane-main"]!.unseenAssistant).toBe(false);
      expect(fetched.byAgentKey["herdr:pane-main"]!.unseenAssistant).toBe(false);
      expect(fetched.revision).toBe(live.revision);

      const flash = vi.fn();
      const mounted = hookRuntime.mount<SearchTriageViewProps>(SearchTriageView, {
        workstreams: ws,
        ideas: [],
        agents: [herdrMain],
        triage: slimTriageForWire(live),
        now: tNow,
        flash,
      });

      setAllSessionsCheckbox(mounted.tree, true);
      vi.advanceTimersByTime(0);
      expect(fetchUrls).toHaveLength(1);
      pendingTriageCalls[0]!.resolve(jsonResponse(fetched));
      await flushMicrotasks();

      expect(collectText(mounted.tree)).toContain("0 finished");
      expect(collectText(mounted.tree)).toContain("Mark all read (0)");
      const rowBefore = findElement(mounted.tree, (el) => el.type === "li" && el.key === "codex:herdr-main");
      expect(rowBefore?.props.className).toBe("triage-session-item state-idle");

      // Live triage disappears, then a fresh GET /api/triage starts and succeeds while triage is still undefined.
      vi.advanceTimersByTime(TRIAGE_REFETCH_MIN_MS);
      mounted.rerender({ workstreams: ws, ideas: [], agents: [herdrMain], triage: undefined, now: tNow, flash });
      vi.advanceTimersByTime(0);
      expect(fetchUrls).toHaveLength(2);
      pendingTriageCalls[1]!.resolve(jsonResponse(await readRouteTriage()));
      await flushMicrotasks();

      // Must stay idle (NOT turn green "done" or restore finished count / Mark read).
      expect(collectText(mounted.tree)).toContain("0 finished");
      expect(collectText(mounted.tree)).toContain("Mark all read (0)");
      const rowAfter = findElement(mounted.tree, (el) => el.type === "li" && el.key === "codex:herdr-main");
      expect(rowAfter?.props.className).toBe("triage-session-item state-idle");
      expect(collectText(rowAfter)).not.toContain("Mark read");

      mounted.unmount();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
