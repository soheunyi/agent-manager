// A manual render cycle for SearchTriageView in Vitest's Node environment.
// Drive actual controls and settle effects between renders without a browser dependency.
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView, AttentionTriageSnapshot, TranscriptHistoryResponse } from "../shared/types.ts";
import * as api from "../web/src/api.ts";
import { SearchTriageView } from "../web/src/SearchTriage.tsx";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  const effects = new Map<number, { deps: unknown[]; cleanup?: () => void }>();
  let index = 0;
  return {
    begin() { index = 0; },
    reset() {
      for (const e of effects.values()) e.cleanup?.();
      effects.clear();
      slots.length = 0;
    },
    useState(initial: unknown) {
      const i = index++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (v: unknown) => { slots[i] = typeof v === "function" ? v(slots[i]) : v; }];
    },
    useRef(initial: unknown) { return slots[index++] ??= { current: initial }; },
    useMemo(fn: () => unknown) { return fn(); },
    useEffect(fn: () => (() => void) | undefined, deps: unknown[]) {
      const i = index++;
      const old = effects.get(i);
      if (old && old.deps.length === deps.length && deps.every((d, j) => Object.is(d, old.deps[j]))) return;
      old?.cleanup?.();
      effects.set(i, { deps, cleanup: fn() });
    },
  };
});
vi.mock("react", async (load) => ({ ...await load<typeof import("react")>(), ...hooks }));
afterEach(() => {
  hooks.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function control(node: ReactNode, name: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = control(child, name);
      if (match) return match;
    }
  } else if (isValidElement<Record<string, unknown>>(node)) {
    if (node.props.type === name || String(node.props.className).split(" ").includes(name)) return node.props;
    return control(node.props.children as ReactNode, name);
  }
}

async function openSession() {
  const flash = vi.fn();
  const sessionId = "codex:local";
  const agent = { id: "a", key: "local", source: "codex-app", title: "Local" } as AgentView;
  const read = vi.spyOn(api, "readTranscriptHistory").mockResolvedValueOnce({
    sessionId, messages: [{ seq: 1, role: "assistant", body: "Existing transcript", at: 1 }], humanSeenSeq: 0,
  } as TranscriptHistoryResponse).mockRejectedValue(new Error("transcript cache temporarily busy"));
  function render(revision = "one") {
    hooks.begin();
    return SearchTriageView({
      agents: [agent], ideas: [], workstreams: [{ id: "ws", name: "Workspace", mainId: "a", threadIds: [] }],
      now: 10, flash, triage: {
        revision, byAgentKey: {}, bySessionId: {
          [sessionId]: { sessionId, agentKey: agent.key, state: "clear", unreadCount: 0 },
        },
      } as unknown as AttentionTriageSnapshot,
    });
  }
  (control(render(), "triage-session-btn")!.onClick as () => void)();
  render();
  await new Promise(resolve => setImmediate(resolve));
  expect(renderToStaticMarkup(render())).toContain("Existing transcript");
  return { render, flash, read };
}

it("keeps the current transcript visible when a background refresh fails", async () => {
  const { render, flash } = await openSession();
  render("two");
  await new Promise(resolve => setImmediate(resolve));
  expect(flash).toHaveBeenCalledWith("transcript cache temporarily busy", true);
  expect(renderToStaticMarkup(render("two"))).toContain("Existing transcript");
});

it("keeps a non-search session open when the search workstream changes", async () => {
  const { render, read } = await openSession();
  const change = control(render(), "search-ws-select")!.onChange as (event: { target: { value: string } }) => void;
  change({ target: { value: "ws" } });
  expect(renderToStaticMarkup(render())).toContain("Existing transcript");
  expect(read).toHaveBeenCalledTimes(1);
});

it("keeps the visible session when widening and restoring the list with no active search", async () => {
  const { render, read } = await openSession();
  vi.useFakeTimers();
  for (const checked of [true, false]) {
    const change = control(render(), "checkbox")!.onChange as (event: { target: { checked: boolean } }) => void;
    change({ target: { checked } });
    expect(renderToStaticMarkup(render())).toContain("Existing transcript");
  }
  expect(read).toHaveBeenCalledTimes(1);
});
