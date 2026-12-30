// "All sessions" lazy fetch: row retention across revision changes and stale responses.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { slimTriageForWire } from "../server/snapshotWire.ts";
import { resolveSessionDot } from "../shared/statusDot.ts";
import { mergeFetchedTriage, retainLiveSessions, scopeTriageSessions, triageForScope } from "../shared/triage.ts";
import type { AgentView, AttentionTriageSnapshot, SessionAttentionView, WorkstreamView } from "../shared/types.ts";
import { SearchPageProbe } from "./searchPageProbe.ts";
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

  it("is the live triage in idea scope and before the fetch lands, and preserves full when live triage is absent in All sessions", () => {
    expect(triageForScope(live, full, "ideas")).toBe(live);
    expect(triageForScope(live, null, "all")).toBe(live);
    expect(triageForScope(undefined, full, "ideas")).toBeUndefined();
    expect(triageForScope(undefined, null, "all")).toBeUndefined();
    expect(triageForScope(undefined, full, "all")).toBe(full);
  });

  it("lists every session once the full triage has landed", () => {
    expect(ids(live)).toEqual(["a"]);
    expect(ids(triageForScope(live, full, "all"))).toEqual(["a", "b", "c"]);
  });

  it("keeps a row visible when the live triage turns it from unread to clear while the refetch is pending, clearing stale counts and flags", () => {
    // Full fetched at r1 (a unread with unseenAssistant). Live r2: a is now clear and unlinked, so the slim wire drops it.
    const fullWithUnseen = tri("r1", [
      s("a", "unread", { unreadCount: 2, hasNew: true, unseenAssistant: true }),
      s("b", "clear"),
      s("c", "clear"),
    ]);
    const liveR2 = slimTriageForWire(tri("r2", [s("a", "clear"), s("b", "clear"), s("c", "clear")]));
    expect(ids(liveR2)).toEqual([]);
    const merged = triageForScope(liveR2, fullWithUnseen, "all")!;
    expect(ids(merged)).toEqual(["a", "b", "c"]);
    // Aggregates and byAgentKey come from the live triage, and omitted row clears stale attention flags.
    expect(merged.revision).toBe("r2");
    expect(merged.totalUnread).toBe(0);
    expect(merged.bySessionId["a"]!.state).toBe("clear");
    expect(merged.bySessionId["a"]!.unreadCount).toBe(0);
    expect(merged.bySessionId["a"]!.hasNew).toBe(false);
    expect(merged.bySessionId["a"]!.unseenAssistant).toBe(false);
    expect(merged.bySessionId["a"]!.turnInProgress).toBe(false);
    const scoped = scopeTriageSessions(merged, [], [], "all");
    expect(scoped.state).toBe("clear");
    expect(scoped.unreadCount).toBe(0);
    expect(scoped.newCount).toBe(0);
    expect(scoped.markReadItems).toEqual([]);
    expect(resolveSessionDot(merged.bySessionId["a"]!, new Map(), merged, [], NOW).status).toBe("idle");
  });

  it("clears stale turnInProgress when a clear unlinked session transitions from Working to idle before refetch completes", () => {
    // Full fetched at r1: orphan-done is clear + Working; orphan-still is clear + Working.
    const fullWorking = tri("r1", [
      s("orphan-done", "clear", { turnInProgress: true, freshnessAt: NOW }),
      s("orphan-still", "clear", { turnInProgress: true, freshnessAt: NOW - 10_000 }),
    ]);
    // Live r2: orphan-done finished its turn (clear + idle -> dropped by slim wire), orphan-still stays Working.
    const liveIdle = slimTriageForWire(
      tri("r2", [
        s("orphan-done", "clear", { turnInProgress: false, freshnessAt: NOW }),
        s("orphan-still", "clear", { turnInProgress: true, freshnessAt: NOW - 10_000 }),
      ]),
    );
    expect(ids(liveIdle)).toEqual(["orphan-still"]);

    const merged = triageForScope(liveIdle, fullWorking, "all")!;
    expect(ids(merged)).toEqual(["orphan-done", "orphan-still"]);
    expect(merged.bySessionId["orphan-done"]!.turnInProgress).toBe(false);
    expect(merged.bySessionId["orphan-still"]!.turnInProgress).toBe(true);

    const dotDone = resolveSessionDot(merged.bySessionId["orphan-done"]!, new Map(), merged, [], NOW);
    const dotStill = resolveSessionDot(merged.bySessionId["orphan-still"]!, new Map(), merged, [], NOW);
    expect(dotDone.status).toBe("idle");
    expect(dotStill.status).toBe("working");

    // Verify derived counts and sort order (working before idle despite older freshnessAt).
    const scoped = scopeTriageSessions(merged, [], [], "all");
    expect(scoped.unreadCount).toBe(0);
    expect(scoped.newCount).toBe(0);
    expect(scoped.state).toBe("clear");
    expect(scoped.markReadItems).toEqual([]);
    const rank = (st: string) => (st === "working" ? 2 : 3);
    const sorted = [...scoped.sessions].sort((a, b) => {
      const da = resolveSessionDot(a, new Map(), merged, [], NOW).status;
      const db = resolveSessionDot(b, new Map(), merged, [], NOW).status;
      return rank(da) - rank(db) || (b.freshnessAt ?? 0) - (a.freshnessAt ?? 0);
    });
    expect(sorted.map((x) => x.sessionId)).toEqual(["orphan-still", "orphan-done"]);

    // Full snapshot input is not mutated.
    expect(fullWorking.bySessionId["orphan-done"]!.turnInProgress).toBe(true);
  });

  it("retains a newly indexed orphan introduced by SSE alone when it clears before the next full fetch", () => {
    const cachedFull = tri("r1", [s("a", "clear")]);
    // r2: SSE introduces a brand-new unread orphan "sse-only" that was not in cachedFull.
    const liveR2 = slimTriageForWire(tri("r2", [s("a", "clear"), s("sse-only", "unread")]));
    const retained = retainLiveSessions(cachedFull, liveR2);
    expect(retained).not.toBe(cachedFull);
    expect(ids(triageForScope(liveR2, retained, "all"))).toEqual(["a", "sse-only"]);

    // r3: "sse-only" is marked read and omitted from slim SSE before GET /api/triage finishes.
    const liveR3 = slimTriageForWire(tri("r3", [s("a", "clear"), s("sse-only", "clear")]));
    expect(ids(liveR3)).toEqual([]);
    const merged = triageForScope(liveR3, retained, "all")!;
    expect(ids(merged)).toEqual(["a", "sse-only"]);
    expect(merged.bySessionId["sse-only"]!.state).toBe("clear");
    expect(merged.bySessionId["sse-only"]!.unreadCount).toBe(0);
    expect(resolveSessionDot(merged.bySessionId["sse-only"]!, new Map(), merged, [], NOW).status).toBe("idle");
  });

  it("keeps last observed live timestamps when an already-cached orphan goes Working -> idle and is omitted", () => {
    const tOld = NOW - 600_000;
    const tMid = NOW - 300_000;
    const tNew = NOW - 30_000;
    const cachedFull = tri("r1", [
      s("orphan-a", "clear", { freshnessAt: tOld, latestTurnAt: tOld, turnInProgress: false }),
      s("orphan-b", "clear", { freshnessAt: tMid, latestTurnAt: tMid, turnInProgress: false }),
    ]);

    // r2: already-cached orphan-a becomes Working with newer activity timestamps (no new session ID added).
    const liveR2 = slimTriageForWire(
      tri("r2", [
        s("orphan-a", "clear", { freshnessAt: tNew, latestTurnAt: tNew, turnInProgress: true }),
        s("orphan-b", "clear", { freshnessAt: tMid, latestTurnAt: tMid, turnInProgress: false }),
      ]),
    );
    const updatedCache = retainLiveSessions(cachedFull, liveR2)!;
    expect(updatedCache).not.toBe(cachedFull);
    expect(updatedCache.bySessionId["orphan-a"]!.freshnessAt).toBe(tNew);
    expect(updatedCache.bySessionId["orphan-a"]!.latestTurnAt).toBe(tNew);

    // Calling retainLiveSessions again with identical live state is a no-op (returns same ref).
    expect(retainLiveSessions(updatedCache, liveR2)).toBe(updatedCache);

    // r3: orphan-a finishes/expires and becomes clear + idle -> slim SSE omits it.
    const liveR3 = slimTriageForWire(
      tri("r3", [
        s("orphan-a", "clear", { freshnessAt: tNew, latestTurnAt: tNew, turnInProgress: false }),
        s("orphan-b", "clear", { freshnessAt: tMid, latestTurnAt: tMid, turnInProgress: false }),
      ]),
    );
    expect(ids(liveR3)).toEqual([]);

    const merged = triageForScope(liveR3, updatedCache, "all")!;
    expect(merged.bySessionId["orphan-a"]!.turnInProgress).toBe(false);
    expect(merged.bySessionId["orphan-a"]!.freshnessAt).toBe(tNew);
    expect(merged.bySessionId["orphan-a"]!.latestTurnAt).toBe(tNew);

    const dotA = resolveSessionDot(merged.bySessionId["orphan-a"]!, new Map(), merged, [], NOW);
    expect(dotA.status).toBe("idle");
    expect(dotA.at).toBe(tNew);
    // Idle sort order keeps orphan-a (tNew) ahead of orphan-b (tMid).
    expect((merged.bySessionId["orphan-a"]!.freshnessAt ?? 0)).toBeGreaterThan(
      merged.bySessionId["orphan-b"]!.freshnessAt ?? 0,
    );
  });

  it("preserves SSE-observed cleared rows and newer timestamps across a delayed GET, and discards pre-request deleted rows even when revisions differ", () => {
    const tOld = NOW - 600_000;
    const tNew = NOW - 30_000;
    const delayedR1 = tri("r1-get", [s("orphan-a", "clear", { freshnessAt: tOld, latestTurnAt: tOld })]);
    const prev = tri("r2-sse", [
      s("orphan-a", "clear", { freshnessAt: tNew, latestTurnAt: tNew, turnInProgress: true }),
      s("sse-new", "unread", { freshnessAt: tNew }),
      s("pre-existing-deleted", "clear", { freshnessAt: tOld }),
    ]);
    // Current live is at r3-sse (distinct revision hash from any GET) where orphan-a and sse-new are clear+idle and omitted.
    const liveR3 = slimTriageForWire(
      tri("r3-sse-with-herdr-focus", [
        s("orphan-a", "clear", { freshnessAt: tNew, latestTurnAt: tNew }),
        s("sse-new", "clear", { freshnessAt: tNew }),
      ]),
    );
    // orphan-a and sse-new were observed in SSE while ticket 1 was in flight; pre-existing-deleted was not.
    const observed = new Map<string, number>([
      ["orphan-a", 1],
      ["sse-new", 1],
      ["pre-existing-deleted", 0],
    ]);

    const mergedAfterDelayed = mergeFetchedTriage(prev, delayedR1, liveR3, 1, observed);
    expect(ids(mergedAfterDelayed)).toEqual(["orphan-a", "sse-new"]);
    expect(mergedAfterDelayed.bySessionId["orphan-a"]!.freshnessAt).toBe(tNew);

    const shown = triageForScope(liveR3, mergedAfterDelayed, "all")!;
    expect(ids(shown)).toEqual(["orphan-a", "sse-new"]);
    expect(shown.bySessionId["sse-new"]!.state).toBe("clear");
    expect(shown.bySessionId["orphan-a"]!.turnInProgress).toBe(false);
    expect(shown.bySessionId["orphan-a"]!.freshnessAt).toBe(tNew);

    // A newer GET (ticket 2) whose revision STILL differs from liveR3 drops sse-new (observed at 1 < 2) when absent on server.
    const newerGetR3 = tri("r3-get-without-herdr-focus", [s("orphan-a", "clear", { freshnessAt: tNew, latestTurnAt: tNew })]);
    expect(newerGetR3.revision).not.toBe(liveR3.revision);
    expect(ids(mergeFetchedTriage(mergedAfterDelayed, newerGetR3, liveR3, 2, observed))).toEqual(["orphan-a"]);
  });

  it("persists omitted Working/attention/agentKey clears in cache so a subsequent undefined live triage or delayed GET cannot resurrect them", () => {
    const cached = tri("r1", [
      s("orphan-work", "clear", { turnInProgress: true }),
      s("codex:old", "unread", { agentKey: "codex-app:a", unseenAssistant: true }),
    ]);
    // Slim live r2 omits both rows (orphan-work went idle; codex:old unlinked and cleared).
    const liveR2 = slimTriageForWire(
      tri("r2", [
        s("orphan-work", "clear", { turnInProgress: false }),
        s("codex:old", "clear", { agentKey: null }),
      ]),
    );
    const clearedIds: string[] = [];
    const synced = retainLiveSessions(cached, liveR2, undefined, (sid) => clearedIds.push(sid))!;
    expect(clearedIds.sort()).toEqual(["codex:old", "orphan-work"]);

    // Subsequent frame with live === undefined must NOT resurrect Working or old agentKey.
    const withoutLive = triageForScope(undefined, synced, "all")!;
    expect(withoutLive.bySessionId["orphan-work"]!.turnInProgress).toBe(false);
    expect(withoutLive.bySessionId["codex:old"]!.agentKey).toBeNull();
    expect(withoutLive.bySessionId["codex:old"]!.state).toBe("clear");
    expect(withoutLive.bySessionId["codex:old"]!.unseenAssistant).toBe(false);

    // Delayed GET captured at r1 (ticket 1) resolving while live === undefined must also stay cleared.
    const mergedDelayed = mergeFetchedTriage(
      synced,
      cached,
      undefined,
      1,
      new Map(),
      new Map([
        ["orphan-work", 1],
        ["codex:old", 1],
      ]),
    );
    expect(mergedDelayed.bySessionId["orphan-work"]!.turnInProgress).toBe(false);
    expect(mergedDelayed.bySessionId["codex:old"]!.agentKey).toBeNull();
    expect(mergedDelayed.bySessionId["codex:old"]!.state).toBe("clear");
  });

  it("syncs cached byAgentKey when a linked chat is marked seen so a subsequent missing-triage frame or delayed GET does not turn it green again", () => {
    const agent: AgentView = {
      id: "id-main",
      key: "codex-app:main",
      source: "codex-app",
      kind: "codex",
      title: "Codex Main",
      status: "idle",
      projects: [],
      lastActivityAt: NOW,
      role: "user-interface",
      roleNote: "",
      parentKey: null,
      parentSource: null,
    };
    const ws: WorkstreamView[] = [{ id: "ws", name: "ws", mainId: "id-main", threadIds: ["id-main"] }];
    const agentByKey = new Map([[agent.key, agent]]);

    const unseen = s("codex:main", "unread", { agentKey: "codex-app:main", unseenAssistant: true });
    const seen = s("codex:main", "clear", {
      agentKey: "codex-app:main",
      unseenAssistant: false,
      humanSeenSeq: 1,
      effectiveSeenAt: NOW,
    });
    const fullUnseen = tri("r1", [unseen], { "codex-app:main": unseen });
    const liveSeen = slimTriageForWire(tri("r2", [seen], { "codex-app:main": seen }));

    const synced = retainLiveSessions(fullUnseen, liveSeen)!;
    expect(synced.byAgentKey["codex-app:main"]!.unseenAssistant).toBe(false);
    expect(synced.bySessionId["codex:main"]!.unseenAssistant).toBe(false);

    // Frame without live triage: dot must stay idle (NOT green "done").
    const withoutLive = triageForScope(undefined, synced, "all")!;
    expect(resolveSessionDot(withoutLive.bySessionId["codex:main"]!, agentByKey, withoutLive, ws, NOW).status).toBe("idle");

    // Delayed GET captured before seen (ticket 1) resolving while live === undefined must also keep byAgentKey seen and counts aligned.
    const mergedDelayed = mergeFetchedTriage(synced, fullUnseen, undefined, 1, new Map([["codex:main", 1]]), undefined, 1);
    expect(mergedDelayed.byAgentKey["codex-app:main"]!.unseenAssistant).toBe(false);
    expect(mergedDelayed.totalUnread).toBe(0);
    expect(mergedDelayed.totalNew).toBe(0);
    expect(resolveSessionDot(mergedDelayed.bySessionId["codex:main"]!, agentByKey, mergedDelayed, ws, NOW).status).toBe("idle");
  });

  it("preserves coherent byAgentKey, lastIndexedAt, and counts across unlink and relink when live triage drops before a delayed GET resolves", () => {
    const t2 = NOW + 5_000;
    const oldLinked = s("codex:old", "unread", { agentKey: "codex-app:a", unseenAssistant: true });
    const newLinked = s("codex:new", "unread", { agentKey: "codex-app:a", unseenAssistant: true, freshnessAt: t2 });
    const fullBefore = tri("r1", [oldLinked], { "codex-app:a": oldLinked });

    // Relink: codex-app:a moves from codex:old -> codex:new; codex:old is clear and omitted from slim SSE.
    const liveRelinked: AttentionTriageSnapshot = {
      ...slimTriageForWire(tri("r2", [newLinked, s("codex:old", "clear", { agentKey: null })], { "codex-app:a": newLinked })),
      lastIndexedAt: t2,
    };
    const syncedRelink = retainLiveSessions(fullBefore, liveRelinked)!;
    const delayedAfterRelink = mergeFetchedTriage(
      syncedRelink,
      fullBefore,
      undefined,
      1,
      new Map([["codex:new", 1]]),
      new Map([["codex:old", 1]]),
      1,
    );
    expect(delayedAfterRelink.byAgentKey["codex-app:a"]?.sessionId).toBe("codex:new");
    expect(delayedAfterRelink.bySessionId["codex:old"]!.agentKey).toBeNull();
    expect(delayedAfterRelink.bySessionId["codex:old"]!.state).toBe("clear");
    expect(delayedAfterRelink.totalUnread).toBe(1);
    expect(delayedAfterRelink.lastIndexedAt).toBe(t2);

    // Unlink: codex-app:a unlinks from codex:old with no replacement, then live drops before delayed GET resolves.
    const liveUnlinked: AttentionTriageSnapshot = {
      ...slimTriageForWire(tri("r3", [s("codex:old", "clear", { agentKey: null })], {})),
      lastIndexedAt: t2,
    };
    const syncedUnlink = retainLiveSessions(fullBefore, liveUnlinked)!;
    const delayedAfterUnlink = mergeFetchedTriage(
      syncedUnlink,
      fullBefore,
      undefined,
      1,
      new Map(),
      new Map([["codex:old", 1]]),
      1,
    );
    expect(delayedAfterUnlink.byAgentKey["codex-app:a"]).toBeUndefined();
    expect(delayedAfterUnlink.bySessionId["codex:old"]!.agentKey).toBeNull();
    expect(delayedAfterUnlink.bySessionId["codex:old"]!.state).toBe("clear");
    expect(delayedAfterUnlink.totalUnread).toBe(0);
    expect(delayedAfterUnlink.lastIndexedAt).toBe(t2);
  });

  it("normalizes stale links from a delayed first GET when cache started empty and SSE delivered a relink or authoritative empty unlink", () => {
    const aLinked = s("codex:A", "unread", { agentKey: "codex-app:a", unseenAssistant: true, hasNew: true });
    const bLinked = s("codex:B", "unread", { agentKey: "codex-app:a", unseenAssistant: true });
    const delayedFirstGet = tri("r1", [aLinked], { "codex-app:a": aLinked });

    // Case 1: Empty cache -> SSE relinks codex-app:a to B -> live drops -> delayed first GET (with A linked) resolves.
    const liveRelink = slimTriageForWire(tri("r2", [bLinked], { "codex-app:a": bLinked }));
    const cachedFromRelink = retainLiveSessions(null, liveRelink)!;
    expect(cachedFromRelink).not.toBeNull();
    const mergedRelink = mergeFetchedTriage(
      cachedFromRelink,
      delayedFirstGet,
      undefined,
      1,
      new Map([["codex:B", 1]]),
      new Map(),
      1,
      new Set(["codex:B"]),
    );
    expect(mergedRelink.byAgentKey["codex-app:a"]?.sessionId).toBe("codex:B");
    expect(mergedRelink.bySessionId["codex:A"]!.agentKey).toBeNull();
    expect(mergedRelink.bySessionId["codex:A"]!.state).toBe("clear");
    expect(mergedRelink.bySessionId["codex:A"]!.unreadCount).toBe(0);
    expect(mergedRelink.bySessionId["codex:A"]!.hasNew).toBe(false);
    expect(mergedRelink.bySessionId["codex:A"]!.unseenAssistant).toBe(false);
    expect(mergedRelink.bySessionId["codex:B"]!.agentKey).toBe("codex-app:a");
    expect(mergedRelink.totalUnread).toBe(1);
    expect(mergedRelink.totalNew).toBe(0);

    // Case 2: Empty cache -> SSE delivers authoritative empty unlink snapshot -> live drops -> delayed first GET resolves.
    const emptyLive = slimTriageForWire(tri("r3", [], {}));
    const cachedFromEmpty = retainLiveSessions(null, emptyLive)!;
    expect(cachedFromEmpty).not.toBeNull();
    const mergedEmpty = mergeFetchedTriage(
      cachedFromEmpty,
      delayedFirstGet,
      undefined,
      1,
      new Map(),
      new Map(),
      1,
      new Set(),
    );
    expect(mergedEmpty.byAgentKey).toEqual({});
    expect(mergedEmpty.bySessionId["codex:A"]!.agentKey).toBeNull();
    expect(mergedEmpty.bySessionId["codex:A"]!.state).toBe("clear");
    expect(mergedEmpty.bySessionId["codex:A"]!.unreadCount).toBe(0);
    expect(mergedEmpty.bySessionId["codex:A"]!.hasNew).toBe(false);
    expect(mergedEmpty.bySessionId["codex:A"]!.unseenAssistant).toBe(false);
    expect(mergedEmpty.totalUnread).toBe(0);
    expect(mergedEmpty.totalNew).toBe(0);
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

describe("Search & Triage page", () => {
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
  const workstreams: WorkstreamView[] = [{ id: "ws", name: "ws", mainId: null, threadIds: ["id-a"] }];

  it("renders the idea-chat list from the slim live triage", () => {
    const linked = s("codex:a", "unread", { agentKey: "codex-app:a" });
    const live = slimTriageForWire(tri("r1", [linked, s("codex:orphan", "clear")], { "codex-app:a": linked }));
    const html = renderToStaticMarkup(
      createElement(SearchPageProbe, { workstreams, ideas: [], agents, triage: live, now: NOW, flash: () => {} }),
    );
    expect(html).toContain('<span>Main and agents</span><span class="ov-row-count">1</span>');
    expect(html).toContain("Idea chat A");
    // The name of a chat without an agent.
    expect(html).not.toContain("A chat that is no longer listed");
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
