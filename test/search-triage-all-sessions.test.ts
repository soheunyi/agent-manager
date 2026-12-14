// "All sessions" lazy fetch: row retention across revision changes and stale responses.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { slimTriageForWire } from "../server/snapshotWire.ts";
import { scopeTriageSessions, triageForScope } from "../shared/triage.ts";
import type { AgentView, AttentionTriageSnapshot, SessionAttentionView, WorkstreamView } from "../shared/types.ts";
import { SearchTriageView } from "../web/src/SearchTriage.tsx";
import { createLatestOnly, nextFetchDelay } from "../web/src/latestOnly.ts";

const NOW = 1_800_000_000_000;

function s(sessionId: string, state: "unread" | "new" | "clear", over: Partial<SessionAttentionView> = {}): SessionAttentionView {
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

function tri(revision: string, sessions: SessionAttentionView[], byAgentKey: Record<string, SessionAttentionView> = {}): AttentionTriageSnapshot {
  return {
    revision,
    lastIndexedAt: NOW,
    indexing: false,
    byAgentKey,
    bySessionId: Object.fromEntries(sessions.map((x) => [x.sessionId, x])),
    totalUnread: sessions.filter((x) => x.state === "unread").length,
    totalNew: 0,
  };
}

const ids = (t: AttentionTriageSnapshot | undefined, agents: AgentView[] = [], ws: WorkstreamView[] = []) =>
  scopeTriageSessions(t, agents, ws, "all").sessions.map((x) => x.sessionId).sort();

describe("triageForScope", () => {
  const full = tri("r1", [s("a", "unread"), s("b", "clear"), s("c", "clear")]);
  const live = slimTriageForWire(full);

  it("is the live triage in idea scope and before the fetch lands", () => {
    expect(triageForScope(live, full, "ideas")).toBe(live);
    expect(triageForScope(live, null, "all")).toBe(live);
    expect(triageForScope(undefined, full, "all")).toBeUndefined();
  });

  it("lists every session once the full triage has landed", () => {
    expect(ids(live)).toEqual(["a"]);
    expect(ids(triageForScope(live, full, "all"))).toEqual(["a", "b", "c"]);
  });

  it("keeps a row visible when the live triage turns it from unread to clear while the refetch is pending", () => {
    // Full fetched at r1 (a unread). Live r2: a is now clear and unlinked, so the slim wire drops it.
    const liveR2 = slimTriageForWire(tri("r2", [s("a", "clear"), s("b", "clear"), s("c", "clear")]));
    expect(ids(liveR2)).toEqual([]);
    const merged = triageForScope(liveR2, full, "all");
    expect(ids(merged)).toEqual(["a", "b", "c"]);
    // Aggregates and byAgentKey come from the live triage.
    expect(merged?.revision).toBe("r2");
    expect(merged?.totalUnread).toBe(0);
  });

  it("prefers the live entry for a session both hold, and shows a new live session before its fetch", () => {
    const liveR2 = slimTriageForWire(tri("r2", [s("a", "new"), s("d", "unread")]));
    const merged = triageForScope(liveR2, full, "all")!;
    expect(merged.bySessionId["a"]!.state).toBe("new");
    expect(merged.bySessionId["d"]).toBeDefined();
    expect(Object.keys(merged.bySessionId).sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("does not change its inputs", () => {
    const before = JSON.stringify([live, full]);
    triageForScope(live, full, "all");
    expect(JSON.stringify([live, full])).toBe(before);
  });
});

describe("createLatestOnly (overlapping lazy fetches)", () => {
  it("applies a newer response and drops an older one that arrives later", () => {
    const g = createLatestOnly();
    const t1 = g.begin();
    const t2 = g.begin();
    expect(g.accept(t2)).toBe(true);
    expect(g.accept(t1)).toBe(false);
  });

  it("applies an older response that arrives first (slow newer fetch), then the newer one", () => {
    const g = createLatestOnly();
    const t1 = g.begin();
    const t2 = g.begin();
    expect(g.accept(t1)).toBe(true);
    expect(g.accept(t2)).toBe(true);
  });

  it("drops every in-flight response after cancel (All sessions turned off), and works again after", () => {
    const g = createLatestOnly();
    const t1 = g.begin();
    const t2 = g.begin();
    g.cancel();
    expect(g.accept(t1)).toBe(false);
    expect(g.accept(t2)).toBe(false);
    const t3 = g.begin();
    expect(g.accept(t3)).toBe(true);
  });

  it("models the page: rows stay while fetches are slow, stale and out of order", () => {
    const g = createLatestOnly();
    const r1Full = tri("r1", [s("a", "unread"), s("b", "clear")]);
    const r2Full = tri("r2", [s("a", "clear"), s("b", "clear"), s("c", "clear")]);
    let held: AttentionTriageSnapshot | null = null;
    const t1 = g.begin(); // opened at r1
    const t2 = g.begin(); // revision changed to r2 before r1 landed
    // Live is at r2 and slim: nothing needs attention. Fetch pending: no rows are known yet.
    const live = slimTriageForWire(tri("r2", [s("a", "clear"), s("b", "clear"), s("c", "clear")]));
    expect(ids(triageForScope(live, held, "all"))).toEqual([]);
    // r2 lands first.
    if (g.accept(t2)) held = r2Full;
    expect(ids(triageForScope(live, held, "all"))).toEqual(["a", "b", "c"]);
    // The stale r1 response arrives late and is ignored: no row is lost or replaced by older data.
    if (g.accept(t1)) held = r1Full;
    expect(held?.revision).toBe("r2");
    expect(ids(triageForScope(live, held, "all"))).toEqual(["a", "b", "c"]);
  });
});

describe("SearchTriageView", () => {
  const agents: AgentView[] = [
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
  const workstreams: WorkstreamView[] = [{ id: "ws", name: "ws", mainId: "id-a", threadIds: ["id-a"] }];

  it("renders the idea-chat list from the slim live triage", () => {
    const linked = s("codex:a", "unread", { agentKey: "codex-app:a" });
    const live = slimTriageForWire(tri("r1", [linked, s("codex:orphan", "clear")], { "codex-app:a": linked }));
    const html = renderToStaticMarkup(
      createElement(SearchTriageView, { workstreams, ideas: [], agents, triage: live, now: NOW, flash: () => {} }),
    );
    expect(html).toContain("Idea chats (1)");
    expect(html).toContain("Idea chat A");
    expect(html).not.toContain("codex:orphan");
  });
});

describe("nextFetchDelay", () => {
  it("starts at once when no fetch started recently, and otherwise waits out the minimum interval", () => {
    expect(nextFetchDelay(0, 10_000)).toBe(0);
    expect(nextFetchDelay(10_000, 12_000)).toBe(3000);
    expect(nextFetchDelay(10_000, 15_000)).toBe(0);
    expect(nextFetchDelay(10_000, 99_000)).toBe(0);
    expect(nextFetchDelay(10_000, 10_000, 1000)).toBe(1000);
  });
});
