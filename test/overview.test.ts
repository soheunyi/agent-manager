import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { MessageView, ProviderUsage } from "../shared/types.ts";
import { buildOverviewDataset } from "../web/src/fixtures/overviewFixtures.ts";
import { validateFixtureDataset } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { COMPACT_GAPS, measureOverviewBox, overviewFit, overviewViewport, stackLayout } from "../web/src/ideaLayout.ts";
import { LAST_LOOK_KEY, LOOK_GAP_MS, nextLook, readLooks, recordLook } from "../web/src/overview/lastLook.ts";
import {
  activeRows, clock, duration, ideaGlyph, ideaLine, ideaRows, latestFindings, mergeMessages, needsOf, newFindingsLine, since, strayNeeds, type World,
} from "../web/src/overview/model.ts";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";
import { decisionRows, logDays, lookRow, type LogRow } from "../web/src/overview/activityLog.ts";
import { marked, snippetOf } from "../web/src/overview/SearchPage.tsx";
import { joinBars, sessionGroups, ticksOf, timelineGroups, usageOf } from "../web/src/overview/sessions.ts";
import { chatOptions, newChat, startNote } from "../web/src/overview/ideaChat.ts";
import { matching } from "../web/src/overview/Jump.tsx";
import { fitTabs, inOrder, moved, quietSince, readOrder, streamRow } from "../web/src/overview/streams.ts";
import { columnOf } from "../web/src/overview/columns.ts";
import { mergeConversation, sentState, withEarlier, withLatest } from "../web/src/overview/conversation.ts";
import { fileOf, parseBlocks, parseInline, plainText } from "../web/src/overview/prose.ts";
import { showSource, splitMath } from "../web/src/overview/tex.ts";
import { PlainProse, Prose } from "../web/src/overview/Prose.tsx";
import type { AgentView, TranscriptHistoryResponse, TranscriptMessageView } from "../shared/types.ts";
import { view } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 5, 10, 14, 0).getTime();

function world(change: Partial<World> = {}): World {
  const { snapshot } = buildOverviewDataset(NOW);
  const base = { agents: snapshot.agents, workstreams: snapshot.workstreams!, ideas: snapshot.ideas!, held: [], now: NOW, ...change };
  return { ...base, places: placeIndex(base.agents, base.workstreams, base.ideas) };
}
const birds = (w: World) => w.workstreams.find((x) => x.id === "ws-birds")!;

describe("last look", () => {
  it("has no baseline on the first look, and keeps one through a visit", () => {
    const first = nextLook(undefined, NOW);
    expect(first).toEqual({ since: null, seen: NOW });
    expect(nextLook(first, NOW + 5 * MIN)).toEqual({ since: null, seen: NOW + 5 * MIN });
  });

  it("starts a new look only after a real absence", () => {
    const before = { since: NOW - 9 * HOUR, seen: NOW };
    expect(nextLook(before, NOW + LOOK_GAP_MS).since).toBe(NOW - 9 * HOUR);
    expect(nextLook(before, NOW + LOOK_GAP_MS + 1)).toEqual({ since: NOW, seen: NOW + LOOK_GAP_MS + 1 });
  });

  it("never moves back when a clock or another tab is behind", () => {
    expect(nextLook({ since: 1, seen: NOW }, NOW - HOUR)).toEqual({ since: 1, seen: NOW });
  });

  it("keeps what another tab wrote, and survives unreadable or blocked storage", () => {
    const data = new Map([[LAST_LOOK_KEY, JSON.stringify({ other: { since: 1, seen: 2 }, broken: { seen: "x" } })]]);
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    recordLook("ws", NOW, storage);
    expect(JSON.parse(data.get(LAST_LOOK_KEY)!)).toEqual({ other: { since: 1, seen: 2 }, ws: { since: null, seen: NOW } });
    expect(readLooks("not json")).toEqual({});
    const blocked = { getItem: () => { throw new Error("blocked"); }, setItem: () => {} };
    expect(recordLook("ws", NOW, blocked)).toEqual({ since: null, seen: NOW });
  });
});

describe("what changed", () => {
  const w = world();
  const findings = latestFindings(w.ideas.filter((i) => i.workstreamId === "ws-birds"), null);

  it("says where findings came in, without repeating them", () => {
    expect(newFindingsLine(findings, NOW - 20 * HOUR)).toBe("New findings from 3 agents");
    expect(newFindingsLine(findings.slice(0, 1), NOW - 20 * HOUR)).toBe(`New findings from ${findings[0]!.idea!.name}`);
    const root = { id: "root", idea: null, text: "root", at: NOW };
    expect(newFindingsLine([root, ...findings], NOW - 20 * HOUR)).toBe("New findings from Main and 3 agents");
    expect(newFindingsLine([root], NOW - 20 * HOUR)).toBe("New findings from Main");
    expect(newFindingsLine(findings, NOW)).toBeNull();
    expect(newFindingsLine(findings, null)).toBeNull();
  });

  it("leaves out the user's own notes, and includes findings on the workstream itself", () => {
    const idea = { ...w.ideas[0]!, latestFinding: { text: "mine", at: NOW, by: "user" } };
    expect(latestFindings([idea], { text: "root", at: 1, by: "ag-main" })).toEqual([{ id: "root", idea: null, text: "root", at: 1 }]);
  });
});

describe("what needs the user", () => {
  it("puts stopped agents first, then the newest decision", () => {
    const w = world();
    expect(needsOf(birds(w), w).map((n) => n.id)).toEqual(["agent:herdr:ag-w-export", "idea:i-separate", "idea:i-priors"]);
  });

  it("includes paused exchanges of this workstream only", () => {
    const held = (id: string, workstreamId: string) => ({
      id, workstreamId, exchangeId: id, edgeKey: "a:b", fromIdeaId: "i-gating", toIdeaId: "i-labels", fromIdeaName: "A", toIdeaName: "B",
      toAgentId: "x", wakeCount: 6, wakeLimit: 6, pausedRevision: 1, createdAt: NOW - 5 * MIN,
    });
    const w = world({ held: [held("h1", "ws-birds"), held("h2", "ws-floods")] });
    expect(needsOf(birds(w), w).map((n) => n.id)).toEqual(["agent:herdr:ag-w-export", "held:h1", "idea:i-separate", "idea:i-priors"]);
    expect(ideaGlyph(w.ideas.find((i) => i.id === "i-labels")!, w)).toBe("need");
  });

  it("finds a stopped worker that belongs to no workstream", () => {
    const stray = view({
      id: "stray", key: "herdr:stray", source: "herdr", status: "blocked", dispatch: { by: "server", at: 1, task: "Lost work" },
      herdr: { paneId: "w9:p1", workspaceId: "w9", tabId: "w9:t1", name: "stray", focused: false, agentSession: "stray" },
    });
    const w = world({ agents: [...world().agents, stray] });
    expect(strayNeeds(w).map((n) => n.id)).toEqual(["agent:herdr:stray"]);
    expect(needsOf(birds(w), w).some((n) => n.id.includes("stray"))).toBe(false);
  });
});

describe("the state dots", () => {
  const chat = (id: string, ideaId: string, status: AgentView["status"], more: Partial<AgentView> = {}) =>
    view({ id, key: `claude-app:${id}`, source: "claude-app", kind: "claude", status, ideaId, lastActivityAt: NOW - 5 * MIN, ...more });
  const mark = (ideaId: string, agents: AgentView[], own: string[], attention: Record<string, object> = {}) => {
    const base = world();
    const w = world({
      agents: [...base.agents, ...agents],
      workstreams: base.workstreams.map((ws) => (ws.id === "ws-birds" ? { ...ws, threadIds: [...ws.threadIds, ...own] } : ws)),
      triage: { byAgentKey: attention, bySessionId: {} } as unknown as World["triage"],
    });
    return ideaGlyph(w.ideas.find((i) => i.id === ideaId)!, w);
  };

  it("tells a chat at rest from an Idea without a chat", () => {
    expect(mark("i-labels", [], [])).toBeNull();
    expect(mark("i-labels", [chat("c", "i-labels", "active")], ["c"])).toBe("seen");
    // A resting worker is not the Idea's chat.
    expect(mark("i-labels", [chat("c", "i-labels", "active")], [])).toBeNull();
  });

  it("puts work before a reply, and a reply before rest", () => {
    const reply = { "claude-app:c": { unseenAssistant: true } };
    expect(mark("i-labels", [chat("c", "i-labels", "active")], ["c"], reply)).toBe("reply");
    expect(mark("i-labels", [chat("c", "i-labels", "active"), chat("d", "i-labels", "active")], ["c"], { ...reply, "claude-app:d": { turnInProgress: true } })).toBe("work");
    expect(mark("i-quant", [chat("c", "i-quant", "recent")], ["c"])).toBe("done");
  });

  it("shows an Antigravity run, and says when it cannot know", () => {
    const agy = (status: AgentView["status"], ago = 0) => mark("i-labels", [chat("c", "i-labels", status, { key: "agy-app:c", source: "agy-app", kind: "agy", lastActivityAt: NOW - ago })], ["c"]);
    expect(agy("working")).toBe("work");
    expect(agy("working", HOUR)).toBe("unsure");
    expect(agy("unknown")).toBe("unsure");
    expect(agy("blocked")).toBe("need");
    expect(agy("idle")).toBe("seen");
  });

  it("counts Main on its workstream's tab", () => {
    const base = world();
    const heat = { ...base.workstreams.find((x) => x.id === "ws-heat")!, mainId: "m", threadIds: ["m"] };
    const tab = (attention: object) => {
      const w = world({ agents: [...base.agents, view({ id: "m", key: "claude-app:m", source: "claude-app", kind: "claude", status: "active", lastActivityAt: NOW })],
        workstreams: [heat], triage: { byAgentKey: { "claude-app:m": attention }, bySessionId: {} } as unknown as World["triage"] });
      const { mark: m, note } = streamRow(heat, w, null, null);
      return [m, note];
    };
    expect(tab({ turnInProgress: true })).toEqual(["work", "1 working"]);
    expect(tab({ unseenAssistant: true })).toEqual(["reply", "New reply"]);
    expect(tab({})[0]).toBeNull();
  });
});

describe("agents and Ideas", () => {
  it("shows stopped, working and recently used agents, without an idle Main", () => {
    const w = world();
    expect(activeRows(birds(w), w).map((r) => [r.agent.id, r.glyph, r.state])).toEqual([
      ["ag-w-export", "need", "Waiting 6 min"],
      ["ag-w-sweep", "work", "38 min"],
      ["ag-w-pretrain", "work", "2 h 10 min"],
      ["ag-priors", "seen", "Seen 12 min ago"],
    ]);
  });

  it("says why an Idea has no result", () => {
    const w = world();
    const line = (id: string) => ideaLine(w.ideas.find((i) => i.id === id)!, w.agents, "ag-main", NOW);
    expect(line("i-separate")).toBe("Proposed by Main");
    expect(line("i-denoiser")).toBe("Last active 1 day ago");
    expect(line("i-labels")).toBeNull();
    expect(line("i-priors")).toMatch(/^Last active 12 min ago$/);
  });

  it("lists every Idea once, even when a parent is missing or two are each other's parent", () => {
    const [a, b] = world().ideas;
    const idea = (id: string, parentId: string | null) => ({ ...a!, id, parentId });
    expect(ideaRows([idea("x", null), idea("y", "x"), idea("z", "gone")]).map((r) => [r.idea.id, r.depth])).toEqual([["x", 0], ["y", 1], ["z", 0]]);
    expect(ideaRows([b!, a!]).map((r) => r.idea.id)).toEqual([a!.id, b!.id]);
  });

  it("merges the message logs, names both ends and drops the server's own notices", () => {
    const m = (id: number, fromAgentId: string | null, via: MessageView["via"], more: Partial<MessageView> = {}): MessageView =>
      ({ id, fromAgentId, via, text: `t${id}`, sentAt: id, outcome: "submitted", error: null, readAt: null, ...more });
    const notes = mergeMessages([
      { to: "Main", messages: [m(1, null, "web"), m(2, null, "am")] },
      { to: "Gating", messages: [m(3, "x", "am", { outcome: "queued" })] },
    ], (id) => id.toUpperCase());
    expect(notes.map((n) => `${n.from} to ${n.to}: ${n.state}`)).toEqual(["X to Gating: Not read yet", "You to Main: null"]);
  });
});

it("writes times the way people say them", () => {
  expect([20_000, 38 * MIN, 2 * HOUR, 130 * MIN, 50 * HOUR].map(duration)).toEqual(["under 1 min", "38 min", "2 h", "2 h 10 min", "2 days"]);
  expect([20_000, 38 * MIN, 119 * MIN, 50 * HOUR].map(since)).toEqual(["just now", "38 min ago", "2 h ago", "2 days ago"]);
  expect([0, 20, 70, 300].map((h) => clock(NOW - h * HOUR, NOW))).toEqual(["14:00", "Yesterday, 18:00", "Sunday, 16:00", "29 May"]);
});

describe("map layout", () => {
  const node = (id: string, parentId: string | null, depth: number) => ({ id, parentId, ...measureOverviewBox(id, depth === 0 ? "root" : depth === 1 ? "label" : "card", depth, false) });
  const nodes = [node("ws", null, 0), node("one", "ws", 1), node("two", "ws", 1), node("one-a", "one", 2), node("one-b", "one", 2), node("two-a", "two", 2)];

  it("keeps the sidebar's order from top to bottom, without overlaps", () => {
    const at = stackLayout(nodes);
    const ys = (ids: string[]) => ids.map((id) => at.get(id)!.y);
    expect(ys(["one", "two"])).toEqual([...ys(["one", "two"])].sort((a, b) => a - b));
    const cards = ys(["one-a", "one-b", "two-a"]);
    expect(cards[1]! - cards[0]!).toBeGreaterThanOrEqual(46);
    expect(cards[2]! - cards[1]!).toBeGreaterThanOrEqual(46);
    expect(at.get("one")!.y).toBe((cards[0]! + cards[1]!) / 2);
  });

  it("shows the whole map when it stays readable, else the part around Main", () => {
    const bounds = { minX: 10, minY: 0, maxX: 610, maxY: 300, width: 600, height: 300 };
    const root = { center: { x: 37, y: 150 }, box: { width: 54, height: 28 } };
    expect(overviewFit(bounds, { width: 700, height: 400 })).toBe(1);
    expect(overviewViewport(bounds, { width: 700, height: 400 }, root)).toEqual({ x: 40, y: 50, zoom: 1 });
    expect(overviewFit(bounds, { width: 380, height: 400 })).toBeNull();
    const near = overviewViewport(bounds, { width: 380, height: 400 }, root);
    expect(near.y + 150 * near.zoom).toBeCloseTo(200);
    expect(near.x + 10 * near.zoom).toBeCloseTo(32);
  });
});

const said = (seq: number, role: "user" | "assistant", body: string, at: number): TranscriptMessageView => ({
  seq, messageUid: `uuid:${seq}`, sessionId: "claude:s", provider: "claude", sourceSessionId: "s", role, body, at,
});
const sent = (id: number, text: string, at: number, more: Partial<MessageView> = {}): MessageView => ({
  id, fromAgentId: null, text, sentAt: at, via: "web", outcome: "submitted", error: null, readAt: at, ...more,
});

describe("column widths", () => {
  it("starts at the designed widths", () => {
    expect([columnOf("split", 1440, null).width, columnOf("list", 1440, null).width, columnOf("map", 1440, null).width]).toEqual([562, 264, 400]);
  });

  it("keeps both sides usable, and gives the wish back when there is room", () => {
    expect(columnOf("split", 1440, 10).width).toBe(360);
    expect(columnOf("split", 1160, 900).width).toBe(1160 - 56 - 400);
    expect(columnOf("split", 1920, 900).width).toBe(900);
    expect(columnOf("map", 1160, 2000).width).toBe(1160 - 56 - 440);
  });
});

describe("conversation", () => {
  const options = { chat: "Main", nameOf: (id: string) => `name of ${id}`, hasMore: false };

  it("puts messages the transcript never holds where they were sent", () => {
    const rows = mergeConversation(
      [said(1, "assistant", "First", 100), said(2, "assistant", "Second", 300)],
      [sent(9, "Waiting", 400, { outcome: "queued", readAt: null }), sent(8, "Between", 200)],
      options,
    );
    expect(rows.map((r) => [r.from, r.text, r.state])).toEqual([
      ["chat", "First", null], ["you", "Between", null], ["chat", "Second", null], ["you", "Waiting", "Not read yet"],
    ]);
  });

  it("shows a message once when the transcript holds it too, under its sender", () => {
    const rows = mergeConversation(
      [said(1, "user", "Run it\nagain ", 1_200), said(2, "user", "Run it again", 9_000)],
      [sent(7, "Run it again", 1_000, { fromAgentId: "a1", via: "am" })],
      options,
    );
    expect(rows.map((r) => [r.from, r.who])).toEqual([["agent", "name of a1"], ["you", "You"]]);
  });

  it("does not match a message with one that was said before it was sent", () => {
    expect(mergeConversation([said(1, "user", "ok", 1_000)], [sent(7, "ok", 60_000)], options)).toHaveLength(2);
  });

  it("says whether a message was picked up, and to open the chat when it was not", () => {
    const at = (rows: ReturnType<typeof mergeConversation>, working: boolean, now: number) => rows.map((r) => sentState(r, "Codex", working, now));
    const waiting = mergeConversation([said(1, "assistant", "Hi", 100)], [sent(9, "Hello", 1_000, { outcome: "queued", readAt: null })], options);
    expect(at(waiting, false, 2_000)).toEqual([null, { text: "Waiting for Codex to read it", open: false }]);
    expect(at(waiting, true, 90_000)[1]).toEqual({ text: "Codex is busy and has not read this yet", open: false });
    expect(at(waiting, false, 90_000)[1]).toEqual({ text: "Codex has not read this. Its chat may be closed.", open: true });

    const log = [sent(8, "First", 500), sent(9, "Hello", 1_000, { outcome: "queued", readAt: 1_500 })];
    expect(at(mergeConversation([], log, options), false, 2_000)).toEqual([null, { text: "Received, no reply yet", open: false }]);
    expect(at(mergeConversation([], log, options), true, 2_000)[1]!.text).toBe("Codex is working on it");
    expect(at(mergeConversation([said(1, "assistant", "Hi", 3_000)], log, options), false, 4_000)).toEqual([null, null, null]);
    expect(at(mergeConversation([], [sent(9, "Hello", 1_000, { outcome: "error" })], options), false, 2_000)).toEqual([{ text: "Not confirmed", open: false }]);
  });

  it("leaves out the server's notices, and sent messages older than the loaded part", () => {
    const rows = mergeConversation([said(5, "assistant", "Here", 500)], [sent(1, "Old", 100), sent(2, "Notice", 600, { via: "am" })], { ...options, hasMore: true });
    expect(rows.map((r) => r.text)).toEqual(["Here"]);
  });

  it("joins pages, and starts over when the index was rebuilt", () => {
    const page = (messages: TranscriptMessageView[], hasMore = false): TranscriptHistoryResponse => ({
      sessionId: "claude:s", coverage: "indexed", messages, hasMore, latestAssistantSeq: 0, humanSeenSeq: 0,
    });
    const [a, b, c, d] = [1, 2, 3, 4].map((n) => said(n, "assistant", `m${n}`, n)) as [TranscriptMessageView, TranscriptMessageView, TranscriptMessageView, TranscriptMessageView];
    const known = withEarlier(page([b, c], true), page([a]));
    expect(known).toMatchObject({ messages: [a, b, c], hasMore: false });
    expect(withLatest(known, page([b, c, d], true))).toMatchObject({ messages: [a, b, c, d], hasMore: false });
    const renumbered = page([{ ...c, seq: 2 }, { ...d, seq: 3 }]);
    expect(withLatest(known, renumbered)).toBe(renumbered);
  });
});

describe("message text", () => {
  it("reads the Markdown agents write", () => {
    const blocks = parseBlocks("## Result\n> Can we stop?\n\nYes, *mostly*:\n1. one\n   more\n   - deep\n2. two\n\n| a | b |\n|---|:-:|\n| 1 | x \\| y |\n\n```py\n# not a heading\n```\n---");
    expect(blocks).toEqual([
      { kind: "heading", level: 2, text: "Result" },
      { kind: "quote", text: "Can we stop?" },
      { kind: "p", text: "Yes, *mostly*:" },
      { kind: "list", items: [{ text: "one\nmore", depth: 0, mark: "1." }, { text: "deep", depth: 1, mark: "•" }, { text: "two", depth: 0, mark: "2." }] },
      { kind: "table", head: ["a", "b"], rows: [["1", "x | y"]] },
      { kind: "code", text: "# not a heading" },
      { kind: "rule" },
    ]);
  });

  it("leaves arithmetic, names and unfinished marks alone", () => {
    for (const plain of ["2 * 3 * 4", "a*b*c", "snake_case_name", "**open", "`open", "18% | 11%"]) {
      expect(parseInline(plain)).toEqual([{ kind: "text", text: plain }]);
      expect(parseBlocks(plain)).toEqual([{ kind: "p", text: plain }]);
    }
  });

  it("shows a link to a file on the computer by its name, and keeps its path to copy", () => {
    const file = (source: string) => {
      const parts = parseInline(source);
      expect(parts).toHaveLength(1);
      const part = parts[0]!;
      if (part.kind !== "file") throw new Error(`${source} is ${part.kind}`);
      const html = renderToStaticMarkup(createElement(Prose, { source }));
      return [/<button[^>]*>(.*?)<\/button>/.exec(html)![1]!.replace(/<[^>]*>/g, ""), part.path, part.line];
    };
    expect(file("[main.pdf](/Users/sam/papers/tides/main.pdf)")).toEqual(["main.pdf", "/Users/sam/papers/tides/main.pdf", null]);
    expect(file("[the draft](/Users/sam/My Papers/run (2)/main.pdf)")).toEqual(["the draft", "/Users/sam/My Papers/run (2)/main.pdf", null]);
    expect(file("[main.pdf](</Users/sam/My Papers/main.pdf>)")).toEqual(["main.pdf", "/Users/sam/My Papers/main.pdf", null]);
    expect(file("[main.pdf](/Users/sam/My%20Papers/main.pdf \"Draft\")")).toEqual(["main.pdf", "/Users/sam/My Papers/main.pdf", null]);
    expect(file("[fit.py](/work/src/fit.py:42)")).toEqual(["fit.py:42", "/work/src/fit.py", "42"]);
    expect(file("[fit.py:42](/work/src/fit.py:42:7)")).toEqual(["fit.py:42", "/work/src/fit.py", "42"]);
    expect(file("[`fit.py`](src/fit.py#L42-L50)")).toEqual(["fit.py:42", "src/fit.py", "42"]);
    expect(file("[notes](notes.md#results)")).toEqual(["notes", "notes.md", null]);
    expect(file("[/work/out/plot.png](/work/out/plot.png)")).toEqual(["plot.png", "/work/out/plot.png", null]);
    expect(file("![](~/figures/plot.png)")).toEqual(["plot.png", "~/figures/plot.png", null]);
    expect(file("[app/[id].tsx](./app/[id].tsx)")).toEqual(["app/[id].tsx", "./app/[id].tsx", null]);
    expect(file("[main.pdf](file:///Users/sam/My%20Papers/main.pdf)")).toEqual(["main.pdf", "/Users/sam/My Papers/main.pdf", null]);
    expect(file("file:///work/out/plot.png")).toEqual(["plot.png", "/work/out/plot.png", null]);
    expect(parseInline("See [a](/work/a.md), then [b](/work/b.md).").map((p) => p.kind)).toEqual(["text", "file", "text", "file", "text"]);
  });

  it("gives the words alone for one line", () => {
    expect(plainText("**Done**: see [`fit.py`](/work/fit.py:3) and *more*")).toBe("Done: see fit.py:3 and more");
  });

  it("does not take other targets for files", () => {
    for (const target of ["//evil.example/x", "file://server/share/a.txt", "javascript:alert(1)", "data:text/html,x", "#results", "mailto:a@example.org", "x", "/work/a%0Arm.sh", "/work/a\u202egnp.sh", "/"]) {
      expect(fileOf(target), target).toBeNull();
    }
    for (const plain of ["f[0](x)", "[1](see above)", "[a](javascript:alert(1))", "[todo] (later)"]) {
      expect(parseInline(plain)).toEqual([{ kind: "text", text: plain }]);
    }
    expect(parseInline("[wiki](https://example.org/Tide_(sea))")).toEqual([{ kind: "link", href: "https://example.org/Tide_(sea)", children: [{ kind: "text", text: "wiki" }] }]);
  });

  it("never turns a message into markup or a script link", () => {
    const html = renderToStaticMarkup(createElement(Prose, { source: "<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](https://example.org/x)." }));
    expect(html).not.toContain("<img");
    expect(html.match(/href="[^"]*"/g)).toEqual(['href="https://example.org/x"']);
  });
});

describe("page", () => {
  const render = (change: object = {}) => {
    const { snapshot } = buildOverviewDataset(NOW);
    const next = { ...snapshot, ...change };
    return renderToStaticMarkup(createElement(OverviewShell, {
      snapshot: next, places: placeIndex(next.agents, next.workstreams ?? [], next.ideas ?? []), now: NOW, lost: false, section: "workstreams",
      onSection: () => {}, onPrevious: () => {}, flash: () => {}, renderOpen: () => null, children: null,
    }));
  };

  it("shows the workstream beside Main, what waits and who works", () => {
    const html = render();
    for (const text of ["Bird-call detection in noisy field recordings", "Conversation with Main", "Claude, seen 4 min ago", "Worker stopped for permission", "Sweep gate thresholds across 14 sites", "Coastal flood nowcasting"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/Router|To-dos/);
  });

  it("offers a first workstream when there is none", () => {
    expect(render({ workstreams: [], ideas: [], agents: [] })).toContain("Start a project");
  });

  it("shows only the hub's workstreams when a hub is mounted", () => {
    const html = render({ hubMailWorkstreams: [{ id: "h", name: "Ledgers" }], hubCatalogRevision: "1" });
    expect(html).toContain("Ledgers");
    expect(html).not.toContain("Coastal flood nowcasting");
    expect(html).not.toContain("Write a message");
  });
});

it("has a valid sample dataset", () => {
  expect(validateFixtureDataset(loadFixtureDataset("overview"))).toBe(true);
});

it("fits three levels of names in the map's column", () => {
  const nodes = [{ id: "r", parentId: null, d: 0 }, { id: "a", parentId: "r", d: 1 }, { id: "b", parentId: "a", d: 2 }]
    .map(({ d, ...n }) => ({ ...n, ...measureOverviewBox("Learned denoiser pretrained on rain and wind recordings", d === 0 ? "root" : "name", d, true) }));
  const at = stackLayout(nodes, COMPACT_GAPS);
  const width = at.get("b")!.x + nodes[2]!.width / 2;
  expect(overviewFit({ width, height: 100 }, { width: 560, height: 600 }, 24)).toBe(1);
});

describe("palette", () => {
  const css = fs.readFileSync(new URL("../web/src/overview/overview.css", import.meta.url), "utf8");
  const [light, dark] = [...css.matchAll(/:root \{([^}]*)\}/g)].map((m) =>
    Object.fromEntries([...m[1]!.matchAll(/--ov-([\w-]+): (#[0-9a-f]{6});/g)].map((t) => [t[1]!, t[2]!]))) as [Record<string, string>, Record<string, string>];
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: string, b: string) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };
  const text: [string, string][] = [
    ...["ink", "ink-2", "ink-3", "select-ink", "bad"].flatMap((ink) => ["page", "ground", "card"].map((on): [string, string] => [ink, on])),
    ["need-ink", "page"], ["ink", "fill"], ["ink", "fill-hover"], ["ink-3", "fill"], ["select-ink", "select-bg"], ["on-select", "select"], ["on-select", "select-hover"], ["on-root", "root"], ["on-rail", "rail"],
  ];
  it.each([["light", light], ["dark", { ...light, ...dark }]] as const)("keeps %s text readable and the amber mark visible", (_name, colors) => {
    const low = [
      ...text.filter(([ink, on]) => contrast(colors[ink]!, colors[on]!) < 4.5),
      ...["page", "ground", "card", "rail"].filter((on) => contrast(colors.need!, colors[on]!) < 3).map((on) => ["need", on]),
    ];
    expect(low).toEqual([]);
  });
});

describe("the record of a workstream", () => {
  const w = world();
  const ws = birds(w);

  it("lists what was sent, found and proposed by day, newest first, with the last look in its place", () => {
    const found: LogRow = { key: "f", kind: "finding", who: "8-bit quantisation", text: "Finding: smaller", at: NOW - 20 * HOUR, ideaId: "i-quant", state: null };
    const rows = [found, ...decisionRows(needsOf(ws, w), (id) => (id === ws.mainId ? "Main" : id)), ...lookRow(NOW - 15 * HOUR)];
    const days = logDays(rows, null, NOW);
    expect(days.map((d) => d.label)).toEqual(["Today", "Yesterday"]);
    expect(days[0]!.rows[0]!.text).toBe("Stopped for permission: Export calibration set for distillation");
    expect(days[1]!.rows.map((r) => r.kind)).toEqual(["look", "finding"]);
    expect(logDays(rows, "finding", NOW).flatMap((d) => d.rows)).toEqual([found]);
  });
});

describe("all sessions", () => {
  it("lists workers and chats by workstream, those that wait first", () => {
    const { snapshot } = buildOverviewDataset(NOW);
    const groups = sessionGroups(snapshot, world());
    expect(groups.map((g) => g.ws?.id)).toEqual(["ws-birds", "ws-floods"]);
    expect(groups[0]!.rows.map((r) => r.state)).toEqual(["need", "work", "work", "seen", "seen", "quiet"]);
    expect(groups[0]!.rows[0]).toMatchObject({ title: "Export calibration set for distillation", active: "Waiting 6 min", host: "studio-mac", older: false });
  });

  it("says when a subscription runs out at this pace", () => {
    const usage = (usedPercent: number, more: Partial<ProviderUsage> = {}): ProviderUsage => ({
      provider: "claude", plan: null, updatedAt: NOW - MIN, stale: false, headroom: 100 - usedPercent, note: null,
      windows: [{ name: "five_hour", usedPercent, resetsAt: NOW + 2 * HOUR, windowMinutes: 300 }], ...more,
    });
    // 75% used in 3 hours: the last quarter goes in one more.
    expect(usageOf(usage(75), NOW)).toMatchObject({ line: "At this pace the 5 hours run out at 15:00.", bars: [{ name: "5 hours", used: 75, passed: 60, resets: "resets 16:00" }] });
    expect(usageOf(usage(30), NOW).line).toBe("Inside its limits at this pace.");
    expect(usageOf(usage(30, { stale: true, updatedAt: NOW - 3 * HOUR }), NOW).line).toBe("Read 3 h ago, so this can be out of date.");
    expect(usageOf(usage(0, { windows: [] }), NOW).line).toBe("No usage has been reported.");
  });
});

describe("timeline", () => {
  it("joins the agents of one Idea into one bar, where waiting for the user wins", () => {
    expect(joinBars([
      [{ status: "working", from: 0, to: 10 }, { status: "idle", from: 10, to: 20 }],
      [{ status: "working", from: 5, to: 12 }, { status: "blocked", from: 12, to: 15 }],
    ])).toEqual([{ status: "working", from: 0, to: 12 }, { status: "blocked", from: 12, to: 15 }]);
  });

  it("has a row for Main and each Idea with something to show, and counts only working time", () => {
    const { timeline } = buildOverviewDataset(NOW);
    const data = { ...timeline, since: NOW - 6 * HOUR + MIN, until: NOW };
    const [first] = timelineGroups(data, world(), {}, "ws-birds");
    expect(first!.tracks.map((t) => t.key)).toEqual(["ws-birds", "i-gating", "i-denoiser", "i-priors", "i-student"]);
    expect(first!.tracks[4]).toMatchObject({ worked: 24 * MIN, kinds: "Codex" });
    expect(first!.tracks[3]!.findings).toHaveLength(1);
  });

  it("puts the axis on whole hours", () => {
    expect(ticksOf(NOW - 2.5 * HOUR, NOW, 6).map((t) => t.label)).toEqual(["12:00", "13:00"]);
  });
});

it("marks the searched words, the whole phrase as one", () => {
  const html = renderToStaticMarkup(createElement("p", null, ...marked("The noise  samples (a+b) have noise", "noise samples")));
  expect(html).toBe("<p>The <mark>noise  samples</mark> (a+b) have <mark>noise</mark></p>");
  expect(marked("a+b", "(")).toEqual(["a+b"]);
});

describe("workstream tabs", () => {
  it("says what waits first, then what is new, then what runs", () => {
    const w = world();
    const floods = w.workstreams.find((x) => x.id === "ws-floods")!;
    expect(streamRow(birds(w), w, null, 0)).toMatchObject({ mark: "need", needs: needsOf(birds(w), w).length });
    expect(streamRow(floods, w, null, null)).toMatchObject({ mark: "work", needs: 0 });
    expect(quietSince(NOW - 26 * HOUR, NOW)).toBe("Quiet since yesterday");
    expect(quietSince(null, NOW)).toBe("Quiet");
  });

  it("keeps the user's order, puts unknown ones last, and moves one next to another", () => {
    const rows = ["a", "b", "c", "d"].map((id) => ({ id }));
    expect(inOrder(rows, ["c", "gone", "a"]).map((r) => r.id)).toEqual(["c", "a", "b", "d"]);
    expect(moved(["a", "b", "c"], "a", "c", true)).toEqual(["b", "c", "a"]);
    expect(moved(["a", "b", "c"], "c", "a", false)).toEqual(["c", "a", "b"]);
    expect(moved(["a", "b"], "a", "gone", true)).toEqual(["a", "b"]);
    expect(readOrder("not json")).toEqual([]);
  });

  it("always shows the open tab", () => {
    const rows = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
    expect(fitTabs(rows, "f", 3000).more).toEqual([]);
    const { shown, more } = fitTabs(rows, "f", 760);
    expect(shown.map((r) => r.id)).toContain("f");
    expect(shown.length + more.length).toBe(6);
    expect(more.length).toBeGreaterThan(0);
  });

  it("finds a place by any part of its name", () => {
    const row = (label: string) => ({ key: label, label, mark: null, note: "", onPick: () => {} });
    const groups = [{ title: "Workstreams", rows: [row("Tide gauges")] }, { title: "Ideas", rows: [row("Learned denoiser"), row("Gauge gaps")] }];
    expect(matching(groups, "GAUGE").flatMap((g) => g.rows.map((r) => r.label)).sort()).toEqual(["Gauge gaps", "Tide gauges"]);
    expect(matching(groups, "nothing").flatMap((g) => g.rows)).toEqual([]);
  });
});

describe("the chat of an Idea", () => {
  const free = view({ id: "ag-free", key: "free", source: "claude-app", kind: "claude", title: "Compare the labellers", lastActivityAt: NOW - 26 * HOUR });
  const withFree = () => {
    const w = world();
    return world({ agents: [...w.agents, free] });
  };

  it("offers free chats before connected ones, and never a Main or a worker", () => {
    const w = withFree();
    const options = chatOptions("i-labels", null, birds(w), w);
    expect(options[0]).toMatchObject({ agent: { id: "ag-free" }, seat: null });
    expect(options.slice(1).every((o) => o.seat !== null)).toBe(true);
    const ids = options.map((o) => o.agent.id);
    for (const ws of w.workstreams) expect(ids).not.toContain(ws.mainId);
    for (const id of ids) expect(w.places.of(w.agents.find((a) => a.id === id)!).kind).not.toBe("worker");
  });

  it("writes a note that starts with the Idea and keeps each finding on one line", () => {
    const w = world();
    const idea = { ...w.ideas.find((i) => i.id === "i-labels")!, description: "" };
    const note = startNote(idea, null, birds(w), ["One\n  two"]);
    expect(note.startsWith(idea.name)).toBe(true);
    expect(note).toContain("- One two");
    expect(note).not.toContain("What it should find out");
  });

  it("recognises only a chat that appeared after the note was copied, in the chosen app", () => {
    const w = withFree();
    const options = chatOptions("i-labels", null, birds(w), w);
    expect(newChat(options, "claude", new Set(), "Audit")?.agent.id).toBe("ag-free");
    expect(newChat(options, "claude", new Set(["free"]), "Audit")).toBeNull();
    expect(newChat(options, "codex", new Set(), "Audit")).toBeNull();
  });
});

it("cuts a search result from the user's own words, not from what the app put around them", () => {
  const body = `# Response annotations:\nInstructions about noise.\n<response-annotations>\n[{"id":"x1","text":"Site 9 is noisy","annotation":"Leave it out"}]\n</response-annotations>\n\n## My request:\nThen rerun`;
  const hit = { role: "user" as const, body, snippet: '...[{"id":"x1"...' };
  expect(snippetOf(hit, "rerun")).toBe("“Site 9 is noisy” Leave it out Then rerun");
  expect(snippetOf({ ...hit, role: "assistant" }, "rerun")).toBe(hit.snippet);
});

it("names the comment that a Codex answer is about", () => {
  expect(plainText(':codex-annotation{index="2" id="x1"} Agreed.')).toBe("Comment 2 Agreed.");
  expect(plainText('`:codex-annotation{index="2"}`')).toBe(':codex-annotation{index="2"}');
});

it("does not show the end of a background task as something the user said", () => {
  const at = { sessionId: "s", at: NOW, role: "user" as const };
  const rows = [{ ...at, seq: 1, body: "<task-notification>\n<status>completed</status>\n</task-notification>" }, { ...at, seq: 2, body: "Go on" }] as unknown as TranscriptMessageView[];
  expect(mergeConversation(rows, [], { chat: "Main", nameOf: (id) => id, hasMore: false }).map((e) => e.text)).toEqual(["Go on"]);
});

describe("formulas", () => {
  const found = (text: string) => splitMath(text).flatMap((p) => (typeof p === "string" ? [] : [[p.tex, p.display] as const]));
  const html = (source: string) => renderToStaticMarkup(createElement(Prose, { source }));

  it("finds each way to write one", () => {
    expect(found("so \\(a_i\\) and $b^2$")).toEqual([["a_i", false], ["b^2", false]]);
    expect(found("\\[\nx = 1\n\\]")).toEqual([["x = 1", true]]);
    expect(found("$$\nx = 1 % why\n+ 2\n$$")).toEqual([["x = 1 + 2", true]]);
    expect(found("\\begin{align}\na &= b \\\\[4pt]\nc &= d\n\\end{align}")).toEqual([["\\begin{align} a &= b \\\\[4pt] c &= d \\end{align}", true]]);
    expect(found("> \\[\n> x\n> \\]")).toEqual([["x", true]]);
    expect(found("the $n$-th of $KL(p, q)$, 값 $x$는, $\\$5$")).toEqual([["n", false], ["KL(p, q)", false], ["x", false], ["\\$5", false]]);
  });

  it("leaves money, shell variables, code and unfinished formulas alone", () => {
    for (const text of [
      "from $5 to $10, or $5-$10", "$20 (about 30 CA$)", "US$5 and US$6", "$HOME/$USER and $PATH", "\"$A:$B\"", "${HOME}/$", "echo $$; kill $$", "costs \\$5 and \\$6",
      "`$x$` and ``\\(y\\)``", "```\n$x$\n\\[\ny\n\\]\n```", "~~~\n$x$", "```sh\n$x$",
      "\\[\nx = 1", "a \\(x", "$$\nx = 1", "$$x", "$x", "\\(a\n\nb\\)", "\\[\n```\ncode\n```\n\\]", "\\\\[4pt] and \\\\]",
    ]) expect(found(text), text).toEqual([]);
  });

  it("loses no text, and stays fast on a long one", () => {
    const text = "a \\(x\\) $5 `$` \\[ y \\] $$ \\] ``` ";
    expect(splitMath(text).map((p) => (typeof p === "string" ? p : p.source)).join("")).toBe(text);
    const start = performance.now();
    for (const piece of ["\\[ ", "$$ ", "$a ", "` `` ", "\\(\n\n"]) splitMath(piece.repeat(16_000));
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("keeps Markdown out of a formula, and a formula out of code", () => {
    const table = html("| a | b |\n|---|---|\n| $p(x|y)$ | $a*b*c$ |");
    expect(table.match(/<td>/g)).toHaveLength(2);
    expect(table).not.toContain("<em>");
    expect(html("1. First\n   \\[\n   - x\n   \\]\n2. Second").match(/<li>/g)).toHaveLength(2);
    expect(html("```\n$x$\n```")).toContain("<pre tabindex=\"0\">$x$</pre>");
    expect(showSource(html("Before\n\\[x\\]\nafter"))).toMatch(/<p>Before<span class="ov-tex is-display".*<\/span>after<\/p>/s);
  });

  it("typesets what is common in answers, and shows the source of what cannot be read", () => {
    const good = html("\\[\n\\underbrace{\\{A_{1},\\ldots,A_{n}\\}}_{\\text{맑은 날}}\n\\quad\\xleftrightarrow{\\;\\text{same site}\\;}\\quad B.\n\\]");
    expect(good).toContain("katex-display");
    expect(good).not.toContain("ov-tex-source");
    expect(html("\\(\\nosuch{x}\\)")).toContain("<code class=\"ov-tex-source\">\\(\\nosuch{x}\\)</code>");
    expect(html("\\(\\text{<img src=x>}\\)")).not.toContain("<img");
    expect(html("\\(\\href{javascript:alert(1)}{x}\\)")).not.toContain("href=");
  });

  it("keeps formulas in one-line summaries", () => {
    const line = renderToStaticMarkup(createElement(PlainProse, { source: "**Error** is\n\\[e^2\\]" }));
    expect(line).toContain("katex");
    expect(line).not.toContain("katex-display");
    expect(plainText("**Error** is $e^2$")).toBe("Error is e^2");
  });
});

it("links to a page or an item in Zotero, and to no other app", () => {
  const html = (source: string) => renderToStaticMarkup(createElement(Prose, { source }));
  for (const address of [
    "zotero://open-pdf/library/items/ABCD2345?page=8",
    "zotero://open-pdf/groups/123456/items/ABCD2345?page=8&annotation=WXYZ6789",
    "zotero://open/library/items/ABCD2345",
    "zotero://select/library/items/ABCD2345",
    "zotero://select/groups/123456/collections/ABCD2345/items/WXYZ6789",
  ]) {
    const href = `href="${address.replaceAll("&", "&amp;")}"`;
    expect(html(`[해당 부분 열기](${address})`)).toBe(`<div class="ov-prose"><p><a ${href} rel="noreferrer">해당 부분 열기</a></p></div>`);
    expect(html(`See ${address}.`)).toContain(`<a ${href}`);
  }
  for (const address of ["zotero://debug/x", "zotero://open-pdf/", "javascript:alert(1)", "javascript:zotero://select/x", "vscode://file/a", "x-apple.systempreferences:a"]) {
    expect(html(`[a](${address})`)).not.toContain("<a ");
  }
});
