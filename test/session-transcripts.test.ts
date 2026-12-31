// What Search & Triage did for chats that wait or have an unread reply, now on All sessions. The functions that made its
// lists are still in shared/, so they say here what the earlier page showed for the same data.

import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionDot } from "../shared/statusDot.ts";
import { scopeTriageSessions } from "../shared/triage.ts";
import type { AgentView, AttentionTriageSnapshot, MarkReadItem, SessionAttentionView, TranscriptHistoryResponse, TranscriptMessageView, WorkstreamView } from "../shared/types.ts";

/** Runs one component: a new state or new props render it again until nothing changes. */
const hooks = vi.hoisted(() => {
  interface Slot { value?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | void }
  let slots: Slot[] = [], at = 0, effects: (() => void)[] = [], changed = () => {};
  const slot = (first: () => Slot): Slot => (slots[at] ??= first(), slots[at++]!);
  const same = (a?: readonly unknown[], b?: readonly unknown[]) => !!a && !!b && a.length === b.length && a.every((d, i) => Object.is(d, b[i]));
  return {
    useState(initial: unknown) {
      const mine = slot(() => ({ value: typeof initial === "function" ? (initial as () => unknown)() : initial })), again = changed;
      return [mine.value, (next: unknown) => {
        const value = typeof next === "function" ? (next as (v: unknown) => unknown)(mine.value) : next;
        if (Object.is(value, mine.value)) return;
        mine.value = value;
        again();
      }];
    },
    useRef: (initial: unknown) => slot(() => ({ value: { current: initial } })).value,
    useMemo(make: () => unknown, deps: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (!same(mine.deps, deps)) Object.assign(mine, { value: make(), deps });
      return mine.value;
    },
    useEffect(run: () => (() => void) | void, deps?: readonly unknown[]) {
      const mine = slot(() => ({}));
      if (same(mine.deps, deps)) return;
      mine.deps = deps;
      effects.push(() => {
        mine.cleanup?.();
        mine.cleanup = run();
      });
    },
    mount<P>(component: (props: P) => ReactNode, first: P) {
      const own: Slot[] = [];
      let props = first, busy = false, dirty = false;
      const view = {
        tree: null as ReactNode,
        render(next: P = props) {
          props = next;
          dirty = true;
          if (busy) return;
          busy = true;
          while (dirty) {
            dirty = false;
            const mine: (() => void)[] = [];
            [slots, at, effects, changed] = [own, 0, mine, () => view.render()];
            view.tree = component(props);
            for (const effect of mine) effect();
          }
          busy = false;
        },
      };
      view.render();
      return view;
    },
  };
});
vi.mock("react", async () => ({ ...(await vi.importActual<object>("react")), useState: hooks.useState, useRef: hooks.useRef, useMemo: hooks.useMemo, useEffect: hooks.useEffect }));
const api = vi.hoisted(() => ({ readTranscriptHistory: vi.fn(), markTriageRead: vi.fn(), readTriage: vi.fn(), sendRouterMessage: vi.fn() }));
vi.mock("../web/src/api.ts", async () => ({ ...(await vi.importActual<object>("../web/src/api.ts")), ...api }));

import { ChatBox } from "../web/src/overview/ChatBox.tsx";
import { shortIds } from "../web/src/overview/sessions.ts";
import { collectText, find, finished, openDetails, SessionsPageProbe, sessionRow, setAllSessions, sideRows, unread, type SessionsProbeProps } from "./sessionsPageProbe.ts";

const NOW = 1_800_000_000_000, MIN = 60_000, DAY = 86_400_000;
const chat = (id: string, over: Partial<AgentView> = {}): AgentView => ({
  id, key: `codex-app:${id}`, title: `Chat ${id}`, source: "codex-app", kind: "codex", status: "recent", projects: [], lastActivityAt: NOW - 5 * MIN,
  role: "unassigned", roleNote: "", parentKey: null, parentSource: null, app: { id, model: null }, ...over,
} as unknown as AgentView);
const session = (id: string, over: Partial<SessionAttentionView> = {}): SessionAttentionView => ({
  sessionId: `codex:${id}`, provider: "codex", agentKey: `codex-app:${id}`, coverage: "indexed", state: "clear", unreadCount: 0, hasNew: false,
  latestAssistantSeq: 7, latestAssistantUid: `uid-${id}`, humanSeenSeq: 7, freshnessAt: NOW - 5 * MIN, latestAssistantAt: NOW - 5 * MIN,
  latestTurnRole: "assistant", latestTurnAt: NOW - 5 * MIN, effectiveSeenAt: NOW, unseenAssistant: false, turnInProgress: false, ...over,
} as SessionAttentionView);
const news = { state: "unread", unreadCount: 2, humanSeenSeq: 5, effectiveSeenAt: 0, unseenAssistant: true } as const;
const triageOf = (sessions: SessionAttentionView[], revision = "one"): AttentionTriageSnapshot => ({
  revision, lastIndexedAt: NOW, indexing: false, totalUnread: 0, totalNew: 0,
  byAgentKey: Object.fromEntries(sessions.filter((s) => s.agentKey).map((s) => [s.agentKey, s])),
  bySessionId: Object.fromEntries(sessions.map((s) => [s.sessionId, s])),
});
const agents = [
  chat("main"),
  // Quiet for a month.
  chat("old", { lastActivityAt: NOW - 30 * DAY, status: "quiet" as AgentView["status"] }),
  // Another chat started it, and the user then connected it to the project. Such a chat asks, but has no transcript.
  chat("sub", { source: "agy-app", kind: "agy", status: "blocked", parentKey: "codex-app:main", parentSource: "agy-parent" } as Partial<AgentView>),
  chat("asks", { status: "blocked" }),
  chat("read"),
  chat("loose"),
];
const workstreams = [{ id: "ws", name: "Birds", mainId: "main", threadIds: ["main", "old", "sub", "asks", "read"] }] as WorkstreamView[];
const gone = session("gone", { ...news, agentKey: null });
const sessions = [
  session("main", news), session("old", { ...news, freshnessAt: NOW - 30 * DAY, latestAssistantAt: NOW - 30 * DAY, latestTurnAt: NOW - 30 * DAY }),
  session("asks"), session("read"), session("loose", news), gone,
];
let flash = vi.fn();
const propsOf = (over: Partial<SessionsProbeProps> = {}): SessionsProbeProps => ({ agents, workstreams, ideas: [], triage: triageOf(sessions), now: NOW, flash, ...over });
const mount = (over?: Partial<SessionsProbeProps>) => hooks.mount(SessionsPageProbe, propsOf(over));
const settle = () => new Promise((ok) => setTimeout(ok, 0));
const history = (id: string, body = `Said in ${id}`, seq = 7): TranscriptHistoryResponse => ({
  sessionId: `codex:${id}`, coverage: "indexed", hasMore: false, humanSeenSeq: 0, latestAssistantSeq: seq, latestAssistantUid: `uid-${id}-${seq}`,
  messages: [{ seq, role: "assistant", body, at: NOW }],
} as unknown as TranscriptHistoryResponse);
const said = (tree: ReactNode): string[] => ((find(tree, (el) => Array.isArray(el.props.messages))?.props.messages ?? []) as TranscriptMessageView[]).map((m) => m.body);
const button = (tree: ReactNode, text: string) => find(tree, (el) => typeof el.props.onClick === "function" && el.props.children === text);
const box = (tree: ReactNode) => find(tree, (el) => el.type === ChatBox);
const inState = (view: { tree: ReactNode }, key: string): string[] => {
  const pick = () => sideRows(view.tree).find((r) => r.key === key)!.onSelect();
  pick();
  const ids = sessions.map((s) => s.sessionId).filter((id) => sessionRow(view.tree, id));
  pick();
  return ids;
};
function later<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((ok) => (resolve = ok)), resolve };
}

beforeEach(() => {
  flash = vi.fn();
  for (const fn of Object.values(api)) fn.mockReset();
  api.readTranscriptHistory.mockImplementation(async (id: string) => history(id.slice("codex:".length)));
  api.markTriageRead.mockImplementation(async ({ items }: { items: MarkReadItem[] }) => ({ updated: items.length }));
  api.readTriage.mockImplementation(async () => triageOf(sessions));
});

describe("the same data as on the earlier page", () => {
  const triage = triageOf(sessions), byKey = new Map(agents.map((a) => [a.key, a]));
  const before = (status: string) => scopeTriageSessions(triage, agents, workstreams, "ideas").sessions
    .filter((s) => resolveSessionDot(s, byKey, triage, workstreams, NOW).status === status).map((s) => s.sessionId);

  it("still finds every chat that waits or has an unread reply, whatever its age and whoever started it", () => {
    expect(before("done").sort()).toEqual(["codex:main", "codex:old"]);
    expect(before("blocked")).toEqual(["codex:asks"]);
    const view = mount();
    expect(inState(view, "reply").sort()).toEqual(before("done").sort());
    expect(inState(view, "need")).toEqual(before("blocked"));
    expect(unread(view.tree)).toBe(2);
    expect(sideRows(view.tree).find((r) => r.key === "need")!.count).toBe(2);
    sideRows(view.tree).find((r) => r.key === "need")!.onSelect();
    expect(collectText(view.tree)).toContain("Chat sub");
  });

  it("marks them all as read, each up to the reply that its row stands for", async () => {
    const view = mount();
    finished(view).markAll!();
    await settle();
    const { items } = api.markTriageRead.mock.calls[0]![0] as { items: MarkReadItem[] };
    expect(items.map((i) => i.sessionId).sort()).toEqual(before("done").sort());
    for (const i of items) expect(i).toEqual({ sessionId: i.sessionId, displayedHighWaterSeq: 7, displayedHighWaterUid: `uid-${i.sessionId.slice(6)}`, markSeenNew: true });
    expect(flash).toHaveBeenCalledWith("Marked 2 sessions read");
  });

  it("marks only what a search left in the list", async () => {
    const view = mount();
    (find(view.tree, (el) => el.props["aria-label"] === "Find a session")!.props.onChange as (e: object) => void)({ target: { value: "chat old" } });
    finished(view).markAll!();
    await settle();
    expect((api.markTriageRead.mock.calls[0]![0] as { items: MarkReadItem[] }).items.map((i) => i.sessionId)).toEqual(["codex:old"]);
  });
});

describe("the transcript of one session", () => {
  it("marks one chat as read up to what was on the page, so a reply that arrives meanwhile stays unread", async () => {
    const view = mount();
    openDetails(view.tree, "codex:main");
    await settle();
    expect(said(view.tree)).toEqual(["Said in main"]);
    const way = later<TranscriptHistoryResponse>();
    api.readTranscriptHistory.mockReturnValue(way.promise);
    view.render(propsOf({ triage: triageOf(sessions.map((s) => (s.sessionId === "codex:main" ? { ...s, latestAssistantSeq: 9, latestAssistantUid: "uid-new" } : s)), "two") }));
    (button(view.tree, "Mark as read")!.props.onClick as () => void)();
    await settle();
    expect(api.markTriageRead).toHaveBeenCalledExactlyOnceWith({ items: [{ sessionId: "codex:main", displayedHighWaterSeq: 7, displayedHighWaterUid: "uid-main-7", markSeenNew: true }] });
  });

  it("offers no mark for a chat that was read", async () => {
    const view = mount();
    openDetails(view.tree, "codex:read");
    await settle();
    expect(said(view.tree)).toEqual(["Said in read"]);
    expect(button(view.tree, "Mark as read")).toBeNull();
  });

  it("follows the chat to its new transcript, and drops a late answer about the old one", async () => {
    const old = later<TranscriptHistoryResponse>();
    api.readTranscriptHistory.mockImplementation((id: string) => (id === "codex:main" ? old.promise : Promise.resolve(history("next", "After the change", 3))));
    const view = mount();
    openDetails(view.tree, "codex:main");
    const next = session("next", { ...news, agentKey: "codex-app:main", latestAssistantSeq: 3 });
    const moved = triageOf([...sessions.slice(1), { ...sessions[0]!, agentKey: null }, next], "two");
    view.render(propsOf({ triage: moved }));
    await settle();
    old.resolve(history("main", "Late"));
    await settle();
    expect(said(view.tree)).toEqual(["After the change"]);
    (button(view.tree, "Mark as read")!.props.onClick as () => void)();
    await settle();
    expect(api.markTriageRead.mock.calls[0]![0].items).toMatchObject([{ sessionId: "codex:next", displayedHighWaterSeq: 3 }]);
  });

  it("stays open while the server sends no transcripts, and to read only once the chat is gone", async () => {
    const onDraft = vi.fn(), drafts = { "chat:main": "Half a thought" };
    const view = mount({ drafts, onDraft });
    openDetails(view.tree, "codex:main");
    await settle();
    view.render(propsOf({ drafts, onDraft, triage: undefined }));
    await settle();
    expect(said(view.tree)).toEqual(["Said in main"]);
    expect(box(view.tree)).not.toBeNull();
    view.render(propsOf({ drafts, onDraft, agents: agents.slice(1), triage: triageOf([{ ...sessions[0]!, agentKey: null }, ...sessions.slice(1)], "two") }));
    await settle();
    expect(said(view.tree)).toEqual(["Said in main"]);
    expect(collectText(view.tree)).toContain("This transcript is linked to no chat in the list");
    expect(box(view.tree)).toBeNull();
    expect(button(view.tree, "Mark as read")).toBeNull();
    expect(onDraft).not.toHaveBeenCalled();
  });

  it("writes to that chat alone, with the draft that was kept for it", async () => {
    const onDraft = vi.fn();
    const view = mount({ drafts: { "chat:main": "Half a thought", ws: "For the project" }, onDraft });
    openDetails(view.tree, "codex:main");
    await settle();
    const props = box(view.tree)!.props as unknown as Parameters<typeof ChatBox>[0];
    expect([props.draft, props.target.agent.id]).toEqual(["Half a thought", "main"]);
    props.onDraft("Half a thought, and more");
    expect(onDraft).toHaveBeenCalledExactlyOnceWith("chat:main", "Half a thought, and more");
    expect(api.sendRouterMessage).not.toHaveBeenCalled();
  });

  it("has no field for a chat outside the projects", async () => {
    const view = mount();
    openDetails(view.tree, "codex:loose");
    await settle();
    expect(said(view.tree)).toEqual(["Said in loose"]);
    expect(box(view.tree)).toBeNull();
  });
});

describe("a chat without a linked transcript", () => {
  const pane = { ...chat("pane"), source: "herdr", app: undefined, status: "done", herdr: { paneId: "w1:p1" } } as unknown as AgentView;
  const more = { agents: [...agents, pane], workstreams: [{ ...workstreams[0]!, threadIds: [...workstreams[0]!.threadIds, "pane"] }] };

  it("stays under New reply and is not said to be read by Mark all as read", async () => {
    const view = mount(more);
    expect(unread(view.tree)).toBe(3);
    sideRows(view.tree).find((r) => r.key === "reply")!.onSelect();
    expect(collectText(view.tree)).toContain("One of these has no linked transcript. Read it in its own chat, because it cannot be marked here.");
    (button(view.tree, "Mark all as read")!.props.onClick as () => void)();
    await settle();
    expect((api.markTriageRead.mock.calls[0]![0] as { items: MarkReadItem[] }).items.map((i) => i.sessionId).sort()).toEqual(["codex:main", "codex:old"]);
  });

  it("leads to Transcripts only, without a guess which one is its own", () => {
    const ended = { ...pane, status: "idle", stopped: { paneId: "w1:p1", stoppedAt: NOW - DAY } } as unknown as AgentView;
    const view = mount({ ...more, agents: [...agents, ended] });
    sideRows(view.tree).find((r) => r.key === "older")!.onSelect();
    const details = find(view.tree, (el) => el.props.label === "Details of Chat pane");
    (details!.props.onClick as () => void)();
    const status = find(view.tree, (el) => "messages" in el.props)!.props.status;
    expect(status).toBe("No transcript is linked to this chat now. If there is one, look for it under Transcripts only.");
    expect(api.readTranscriptHistory).not.toHaveBeenCalled();
  });
});

describe("a transcript without a chat", () => {
  it("adds nothing to the usual list, its counts or what is unread, and is not read from the server for them", () => {
    const view = mount(), without = mount({ triage: triageOf(sessions.filter((s) => s !== gone)) });
    expect(collectText(view.tree)).toBe(collectText(without.tree));
    expect(collectText(view.tree)).not.toContain("codex:gone");
    expect(finished(view).ids).not.toContain("codex:gone");
    expect(api.readTriage).not.toHaveBeenCalled();
  });

  it("has its own name also where the IDs begin alike, and is found by the whole ID", async () => {
    const ids = ["0199f0aa-1111-7000-8000-00000000a001", "0199f0aa-2222-7000-8000-00000000b002"];
    const alike = triageOf(ids.map((id) => session(id, { agentKey: null })));
    api.readTriage.mockResolvedValue(alike);
    const view = mount({ triage: alike });
    setAllSessions(view.tree, true);
    await settle();
    const name = (id: string) => find(sessionRow(view.tree, `codex:${id}`), (el) => el.type === "button")!.props.children;
    expect(ids.map(name)).toEqual(["Codex chat 0000a001", "Codex chat 0000b002"]);
    (find(view.tree, (el) => el.props["aria-label"] === "Find a session")!.props.onChange as (e: object) => void)({ target: { value: ids[1] } });
    expect(ids.map((id) => sessionRow(view.tree, `codex:${id}`) !== null)).toEqual([false, true]);
    openDetails(view.tree, `codex:${ids[1]}`);
    await settle();
    expect(api.readTranscriptHistory).toHaveBeenLastCalledWith(`codex:${ids[1]}`, expect.anything());
    // The same end as well: only then is more of the ID shown.
    expect([...shortIds(["aaaa-1-00000000", "bbbb-2-00000000", "cccc-3-12345678"]).values()].sort()).toEqual(["12345678", "a-1-00000000", "b-2-00000000"]);
  });

  it("can be found and read when asked for, without a mark or a field", async () => {
    const view = mount();
    setAllSessions(view.tree, true);
    await settle();
    expect(sessions.map((s) => s.sessionId).filter((id) => sessionRow(view.tree, id))).toEqual(["codex:gone"]);
    openDetails(view.tree, "codex:gone");
    await settle();
    expect(said(view.tree)).toEqual(["Said in gone"]);
    expect(button(view.tree, "Mark as read")).toBeNull();
    expect(box(view.tree)).toBeNull();
    expect(api.markTriageRead).not.toHaveBeenCalled();
  });
});
