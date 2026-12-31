// A manual render cycle for the transcript in the sheet of a session, in Vitest's Node environment.
// Drive actual controls and settle effects between renders without a browser dependency.
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView, AttentionTriageSnapshot, TranscriptHistoryResponse, TranscriptMessageView } from "../shared/types.ts";
import * as api from "../web/src/api.ts";
import { find, openDetails, SessionsPageProbe, setAllSessions, sideRows } from "./sessionsPageProbe.ts";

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

/** The bodies of the messages on the page. */
const transcript = (tree: ReactNode): string[] =>
  ((find(tree, (el) => Array.isArray(el.props.messages))?.props.messages ?? []) as TranscriptMessageView[]).map((m) => m.body);

async function openSession() {
  const flash = vi.fn();
  const sessionId = "codex:local";
  const agent = { id: "a", key: "local", source: "codex-app", kind: "codex", status: "idle", title: "Local", projects: [], lastActivityAt: 1 } as unknown as AgentView;
  const read = vi.spyOn(api, "readTranscriptHistory").mockResolvedValueOnce({
    sessionId, messages: [{ seq: 1, role: "assistant", body: "Existing transcript", at: 1 }], humanSeenSeq: 0,
  } as TranscriptHistoryResponse).mockRejectedValue(new Error("transcript cache temporarily busy"));
  function render(revision = "one") {
    hooks.begin();
    return SessionsPageProbe({
      agents: [agent], ideas: [], workstreams: [{ id: "ws", name: "Workspace", mainId: "a", threadIds: [] }],
      now: 10, flash, triage: {
        revision, byAgentKey: { [agent.key]: { sessionId } }, bySessionId: {
          [sessionId]: { sessionId, agentKey: agent.key, state: "clear", unreadCount: 0 },
        },
      } as unknown as AttentionTriageSnapshot,
    });
  }
  openDetails(render(), sessionId);
  render();
  await new Promise(resolve => setImmediate(resolve));
  expect(transcript(render())).toContain("Existing transcript");
  return { render, flash, read };
}

it("keeps the current transcript visible when a background refresh fails", async () => {
  const { render, flash } = await openSession();
  render("two");
  await new Promise(resolve => setImmediate(resolve));
  expect(flash).toHaveBeenCalledWith("transcript cache temporarily busy", true);
  expect(transcript(render("two"))).toContain("Existing transcript");
});

it("keeps a session open when the state filter changes", async () => {
  const { render, read } = await openSession();
  sideRows(render()).find((r) => ["seen", "quiet"].includes(r.key))!.onSelect();
  expect(transcript(render())).toContain("Existing transcript");
  expect(read).toHaveBeenCalledTimes(1);
});

it("keeps the visible session when the list goes to the transcripts without a chat and back", async () => {
  const { render, read } = await openSession();
  vi.useFakeTimers();
  for (const all of [true, false]) {
    setAllSessions(render(), all);
    expect(transcript(render())).toContain("Existing transcript");
  }
  expect(read).toHaveBeenCalledTimes(1);
});
