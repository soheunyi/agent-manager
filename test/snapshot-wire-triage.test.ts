import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { slimTriageForWire, snapshotForWire } from "../server/snapshotWire.ts";
import { resolveAgentDot, resolveSessionDot } from "../shared/statusDot.ts";
import { computeCanonicalAttentionRollups, scopeTriageSessions } from "../shared/triage.ts";
import type {
  AgentView,
  AttentionState,
  AttentionTriageSnapshot,
  IdeaView,
  SessionAttentionView,
  Snapshot,
  WorkstreamView,
} from "../shared/types.ts";

const NOW = 1_800_000_000_000;

function agent(key: string, id: string, over: Partial<AgentView> = {}): AgentView {
  return {
    id,
    key,
    source: "codex-app",
    kind: "codex",
    title: key,
    status: "idle",
    projects: ["/p"],
    lastActivityAt: NOW - 60_000,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...over,
  };
}

function session(sessionId: string, state: AttentionState, over: Partial<SessionAttentionView> = {}): SessionAttentionView {
  return {
    sessionId,
    agentKey: null,
    coverage: "indexed",
    unreadCount: state === "unread" ? 2 : 0,
    hasNew: state === "new",
    state,
    latestAssistantSeq: 7,
    latestAssistantUid: `uid-${sessionId}`,
    humanSeenSeq: 0,
    freshnessAt: NOW - 1000,
    latestAssistantAt: NOW - 2000,
    latestTurnRole: "assistant",
    latestTurnAt: NOW - 2000,
    effectiveSeenAt: 0,
    unseenAssistant: state !== "clear",
    turnInProgress: false,
    ...over,
  };
}

/** Same shape as TranscriptStore.triageSnapshot: linked entries are one object in both maps. */
function fixture() {
  const mainA = agent("codex-app:a", "id-a");
  const mainB = agent("codex-app:b", "id-b");
  const worker = agent("codex-app:w", "id-w");
  const agents = [mainA, mainB, worker];
  const linkedUnread = session("codex:a", "unread", { agentKey: "codex-app:a" });
  const linkedClear = session("codex:b", "clear", { agentKey: "codex-app:b", unseenAssistant: true, turnInProgress: true });
  const linkedWorkerClear = session("codex:w", "clear", { agentKey: "codex-app:w" });
  const orphanUnread = session("codex:orphan-unread", "unread");
  const orphanNew = session("codex:orphan-new", "new");
  const orphanClear1 = session("codex:orphan-clear-1", "clear");
  const orphanClear2 = session("codex:orphan-clear-2", "clear");
  const unmatched: SessionAttentionView = {
    ...session("unmatched:codex-app:x", "clear", { agentKey: "codex-app:x", coverage: "unmatched" }),
    unreadCount: 0,
    hasNew: false,
  };
  const triage: AttentionTriageSnapshot = {
    revision: "rev-1",
    lastIndexedAt: NOW,
    indexing: false,
    byAgentKey: {
      "codex-app:a": linkedUnread,
      "codex-app:b": linkedClear,
      "codex-app:w": linkedWorkerClear,
      "codex-app:x": unmatched,
    },
    bySessionId: Object.fromEntries(
      [linkedUnread, linkedClear, linkedWorkerClear, orphanUnread, orphanNew, orphanClear1, orphanClear2].map((s) => [s.sessionId, s]),
    ),
    totalUnread: 4,
    totalNew: 1,
  };
  const workstreams: WorkstreamView[] = [{ id: "ws1", name: "ws", mainId: "id-a", threadIds: ["id-a", "id-b"] }];
  const ideas: IdeaView[] = [];
  return { agents, triage, workstreams, ideas };
}

describe("slimTriageForWire", () => {
  it("keeps bySessionId entries iff non-clear or referenced by byAgentKey", () => {
    const { triage } = fixture();
    const slim = slimTriageForWire(triage);
    expect(Object.keys(slim.bySessionId).sort()).toEqual(
      ["codex:a", "codex:b", "codex:orphan-new", "codex:orphan-unread", "codex:w"].sort(),
    );
    // clear and unreferenced: dropped.
    expect(slim.bySessionId["codex:orphan-clear-1"]).toBeUndefined();
    expect(slim.bySessionId["codex:orphan-clear-2"]).toBeUndefined();
    // clear but referenced by byAgentKey: kept.
    expect(slim.bySessionId["codex:b"]).toBeDefined();
    expect(slim.bySessionId["codex:w"]).toBeDefined();
  });

  it("keeps every non-clear entry and leaves byAgentKey and aggregates unchanged", () => {
    const { triage } = fixture();
    const slim = slimTriageForWire(triage);
    for (const [sid, s] of Object.entries(triage.bySessionId)) {
      if (s.state !== "clear") expect(slim.bySessionId[sid]).toEqual(s);
    }
    expect(slim.byAgentKey).toEqual(triage.byAgentKey);
    expect(slim.revision).toBe(triage.revision);
    expect(slim.lastIndexedAt).toBe(triage.lastIndexedAt);
    expect(slim.indexing).toBe(triage.indexing);
    expect(slim.totalUnread).toBe(triage.totalUnread);
    expect(slim.totalNew).toBe(triage.totalNew);
  });

  it("does not mutate the complete in-memory triage", () => {
    const { triage } = fixture();
    const before = JSON.stringify(triage);
    const count = Object.keys(triage.bySessionId).length;
    slimTriageForWire(triage);
    expect(JSON.stringify(triage)).toBe(before);
    expect(Object.keys(triage.bySessionId)).toHaveLength(count);
  });

  it("serializes fewer bytes when clear orphans exist", () => {
    const { triage } = fixture();
    expect(JSON.stringify(slimTriageForWire(triage)).length).toBeLessThan(JSON.stringify(triage).length);
  });
});

describe("snapshotForWire", () => {
  it("returns the same snapshot object when there is no triage", () => {
    const snap = { generatedAt: NOW, agents: [] } as unknown as Snapshot;
    expect(snapshotForWire(snap)).toBe(snap);
  });

  it("slims only triage and keeps the server's snapshot complete, including turnInProgress and the opened-seen lookup", () => {
    const { agents, triage } = fixture();
    const snap = { generatedAt: NOW, agents, triage } as unknown as Snapshot;
    const wire = snapshotForWire(snap);
    expect(wire).not.toBe(snap);
    expect(wire.agents).toBe(snap.agents);
    expect(snap.triage).toBe(triage);
    expect(Object.keys(snap.triage!.bySessionId)).toHaveLength(7);
    // main.ts isCodexTurnInProgress reads byAgentKey on the in-memory snapshot.
    expect(snap.triage!.byAgentKey["codex-app:b"]!.turnInProgress).toBe(true);
    // main.ts markAgentOpenedSeen falls back to bySessionId for an orphan clear session: still there in memory.
    expect(snap.triage!.bySessionId["codex:orphan-clear-1"]).toBeDefined();
    expect(wire.triage!.bySessionId["codex:orphan-clear-1"]).toBeUndefined();
  });
});

describe("client compatibility with the slim wire triage", () => {
  const wireOf = (t: AttentionTriageSnapshot) => JSON.parse(JSON.stringify(slimTriageForWire(t))) as AttentionTriageSnapshot;

  it("resolveAgentDot is identical for every agent", () => {
    const { agents, triage, workstreams } = fixture();
    const slim = wireOf(triage);
    for (const a of agents) {
      expect(resolveAgentDot(a, slim, workstreams, NOW)).toEqual(resolveAgentDot(a, triage, workstreams, NOW));
    }
  });

  it("resolveSessionDot is identical for every session the wire still carries", () => {
    const { agents, triage, workstreams } = fixture();
    const slim = wireOf(triage);
    const byKey = new Map(agents.map((a) => [a.key, a]));
    for (const s of Object.values(slim.bySessionId)) {
      expect(resolveSessionDot(s, byKey, slim, workstreams, NOW)).toEqual(
        resolveSessionDot(triage.bySessionId[s.sessionId]!, byKey, triage, workstreams, NOW),
      );
    }
  });

  it("mark-all-read items (Object.values(bySessionId) in computeCanonicalAttentionRollups) are identical", () => {
    const { agents, triage, workstreams, ideas } = fixture();
    const full = computeCanonicalAttentionRollups(workstreams, ideas, agents, triage);
    const slim = computeCanonicalAttentionRollups(workstreams, ideas, agents, wireOf(triage));
    expect(slim.allMarkReadItems).toEqual(full.allMarkReadItems);
    expect(slim.byWorkstreamId.get("ws1")).toEqual(full.byWorkstreamId.get("ws1"));
  });

  it("scopeTriageSessions: idea scope is identical; all scope keeps totals and mark-read items and loses only clear unreferenced sessions", () => {
    const { agents, triage, workstreams } = fixture();
    const slim = wireOf(triage);
    const fullIdeas = scopeTriageSessions(triage, agents, workstreams, "ideas");
    const slimIdeas = scopeTriageSessions(slim, agents, workstreams, "ideas");
    expect(slimIdeas.sessions).toEqual(fullIdeas.sessions);
    expect(slimIdeas.markReadItems).toEqual(fullIdeas.markReadItems);
    expect(slimIdeas.unreadCount).toBe(fullIdeas.unreadCount);

    const fullAll = scopeTriageSessions(triage, agents, workstreams, "all");
    const slimAll = scopeTriageSessions(slim, agents, workstreams, "all");
    expect(slimAll.unreadCount).toBe(fullAll.unreadCount);
    expect(slimAll.newCount).toBe(fullAll.newCount);
    expect(slimAll.state).toBe(fullAll.state);
    expect(slimAll.markReadItems).toEqual(fullAll.markReadItems);
    const missing = fullAll.sessions.filter((s) => !slimAll.sessions.some((t) => t.sessionId === s.sessionId));
    expect(missing.map((s) => s.sessionId).sort()).toEqual(["codex:orphan-clear-1", "codex:orphan-clear-2"]);
    expect(missing.every((s) => s.state === "clear" && s.agentKey === null)).toBe(true);
  });
});

describe("serialized routes use the wire form", () => {
  const main = fs.readFileSync(path.join(import.meta.dirname, "../server/main.ts"), "utf8");

  it("/api/snapshot and /api/events (first frame and broadcast) serialize snapshotForWire", () => {
    expect(main).toContain("sendJson(res, 200, snapshotForWire(snapshot))");
    expect(main).toContain("`data: ${JSON.stringify(snapshotForWire(snapshot))}\\n\\n`");
    expect(main).toContain("`data: ${JSON.stringify(snapshotForWire(next))}\\n\\n`");
  });

  it("no route serializes the complete snapshot any more", () => {
    expect(main).not.toMatch(/sendJson\(res, 200, snapshot\)/);
    expect(main).not.toMatch(/JSON\.stringify\((snapshot|next)\)/);
  });

  it("the in-memory readers still use the complete snapshot", () => {
    expect(main).toContain("snapshot.triage?.byAgentKey[`codex-app:${threadId}`]?.turnInProgress === true");
    expect(main).toContain("const triageAtOpen = snapshot.triage;");
  });
});
