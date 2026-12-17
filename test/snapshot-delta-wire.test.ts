// Runtime & unit tests for the opt-in `snapshotDelta=1` SSE patch stream (shared/wireFrame.ts,
// server/snapshotWire.ts, web/src/api.ts), covering:
// 1. Exact usage freshness (usage[].updatedAt advancing with constant values) and stale transitions.
// 2. Steady-state wire byte reduction (>=80%) with exact parity against full wire snapshots.
// 3. Revision continuity, gap/mismatch fail-closed resync (null), and full reconnect recovery.
// 4. Strict backwards compatibility for legacy clients and existing `triageDelta=1` clients.

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  broadcastSnapshot,
  handleSnapshotRoute,
  snapshotBroadcastSignature,
  snapshotForWire,
} from "../server/snapshotWire.ts";
import {
  diffSnapshotToPatch,
  isSnapshotDeltaPatch,
  resolveWireFrame,
  SNAPSHOT_DELTA_PARAM,
  SNAPSHOT_PATCH_KEY,
  SNAPSHOT_REV_KEY,
  snapshotRevisionOf,
  TRIAGE_DELTA_PARAM,
  TRIAGE_OMITTED_KEY,
  type StreamWireFrame,
} from "../shared/wireFrame.ts";
import type {
  AgentView,
  AttentionTriageSnapshot,
  ProviderUsage,
  SessionAttentionView,
  Snapshot,
  SnapshotDeltaPatch,
} from "../shared/types.ts";
import { applyWireFrame } from "../web/src/api.ts";

const NOW = 1_800_000_000_000;

function makeAgent(i: number, lastActivityAt: number, overrides: Partial<AgentView> = {}): AgentView {
  return {
    id: `id-${i}`,
    key: `codex-app:thread-${i}`,
    session: { product: "codex-app", id: `thread-${i}` },
    source: "codex-app",
    kind: "codex",
    title: `Agent conversation ${i} with descriptive title text`,
    status: "active",
    projects: [`/Users/test/workspace/project-${i % 5}`],
    lastActivityAt,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    app: { id: `thread-${i}`, model: "gpt-5" },
    ...overrides,
  };
}

function makeSessionView(
  sessionId: string,
  agentKey: string | null,
  freshnessAt: number,
  state: "unread" | "new" | "clear" = "clear",
): SessionAttentionView {
  return {
    sessionId,
    agentKey,
    coverage: "indexed",
    unreadCount: state === "unread" ? 1 : 0,
    hasNew: state === "new",
    state,
    latestAssistantSeq: 5,
    latestAssistantUid: `uid-${sessionId}`,
    humanSeenSeq: state === "unread" ? 4 : 5,
    freshnessAt,
    latestAssistantAt: freshnessAt,
    latestTurnRole: "assistant",
    latestTurnAt: freshnessAt,
    effectiveSeenAt: freshnessAt,
    unseenAssistant: state === "unread",
    turnInProgress: false,
  };
}

function makeUsage(
  provider: ProviderUsage["provider"],
  updatedAt: number,
  usedPercent: number,
  stale = false,
): ProviderUsage {
  return {
    provider,
    plan: "pro",
    windows: [{ name: "five_hour", usedPercent, resetsAt: NOW + 3_600_000, windowMinutes: 300 }],
    updatedAt,
    stale,
    headroom: stale ? null : 100 - usedPercent,
    note: stale ? "reading is older than 2 hours" : null,
    authError: null,
  };
}

function makeLargeSnapshot(agentCount: number, now: number, usageAt = now, claudeStale = false): Snapshot {
  const agents: AgentView[] = [];
  const byAgentKey: Record<string, SessionAttentionView> = {};
  const bySessionId: Record<string, SessionAttentionView> = {};
  for (let i = 0; i < agentCount; i++) {
    const a = makeAgent(i, now - i * 1000);
    agents.push(a);
    const sid = `codex:thread-${i}`;
    const view = makeSessionView(sid, a.key, now - i * 1000, i === 0 ? "unread" : "clear");
    byAgentKey[a.key] = view;
    bySessionId[sid] = view;
  }
  bySessionId["codex:orphan-clear"] = makeSessionView("codex:orphan-clear", null, now - 500_000, "clear");
  const triage: AttentionTriageSnapshot = {
    revision: "rev-1",
    lastIndexedAt: now,
    indexing: false,
    byAgentKey,
    bySessionId,
    totalUnread: 1,
    totalNew: 0,
  };
  return {
    localMachine: "laptop",
    generatedAt: now,
    agents,
    health: [
      { source: "herdr", ok: true, error: null, count: 4 },
      { source: "codex-app", ok: true, error: null, count: agentCount },
      { source: "registry", ok: true, error: null, count: agentCount },
    ],
    followedMissing: 0,
    followedUnavailable: [],
    workstreams: [{ id: "ws-1", name: "Agent Manager", mainId: "id-0", threadIds: ["id-0", "id-1"] }],
    ideas: [
      {
        id: "idea-1",
        workstreamId: "ws-1",
        parentId: null,
        name: "Refresh efficiency",
        description: "Cut per-refresh work and SSE wire bytes.",
        status: "open",
        pending: null,
        latestFinding: null,
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      },
    ],
    ideaLinks: [],
    rootFindings: {},
    usage: [
      makeUsage("claude", usageAt, 20, claudeStale),
      makeUsage("codex", usageAt, 30, false),
      makeUsage("agy", usageAt, 10, false),
    ],
    todoCounts: { "ws-1": { open: 2, total: 5, revision: "t1" } },
    triage,
    peerEdgeCounts: {},
  };
}

interface SseStream {
  bytes: number[];
  rawFrames: string[];
  next(): Promise<{ raw: string; parsed: StreamWireFrame; bytes: number }>;
  close(): void;
}

describe("opt-in snapshotDelta=1 SSE stream and freshness exactness", () => {
  let server: http.Server;
  let port = 0;
  let current: Snapshot;
  const clients = new Set<http.ServerResponse>();
  const openReqs: http.ClientRequest[] = [];

  beforeEach(async () => {
    current = makeLargeSnapshot(150, NOW);
    clients.clear();
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!handleSnapshotRoute({ getSnapshot: () => current, clients }, req, res, url, req.method ?? "GET")) {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const r of openReqs.splice(0)) r.destroy();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  function connect(pathAndQuery: string): Promise<SseStream> {
    return new Promise((resolve) => {
      const queue: Array<{ raw: string; parsed: StreamWireFrame; bytes: number }> = [];
      const waiters: Array<(item: { raw: string; parsed: StreamWireFrame; bytes: number }) => void> = [];
      const bytes: number[] = [];
      const rawFrames: string[] = [];
      let buf = "";
      const req = http.get({ host: "127.0.0.1", port, path: pathAndQuery }, (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const rawLine = buf.slice(0, idx + 2);
            buf = buf.slice(idx + 2);
            if (!rawLine.startsWith("data: ")) continue;
            const jsonText = rawLine.slice(6, -2);
            const frameBytes = Buffer.byteLength(rawLine, "utf8");
            const item = { raw: jsonText, parsed: JSON.parse(jsonText) as StreamWireFrame, bytes: frameBytes };
            bytes.push(frameBytes);
            rawFrames.push(jsonText);
            const w = waiters.shift();
            if (w) w(item);
            else queue.push(item);
          }
        });
        resolve({
          bytes,
          rawFrames,
          next: () => (queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise((r) => waiters.push(r))),
          close: () => req.destroy(),
        });
      });
      openReqs.push(req);
    });
  }

  async function waitForClients(n: number): Promise<void> {
    for (let i = 0; i < 100 && clients.size < n; i++) await new Promise((r) => setTimeout(r, 5));
    expect(clients.size).toBe(n);
  }

  it("keeps usage[].updatedAt and stale transitions exact across delta updates even when usage values stay constant", async () => {
    current = makeLargeSnapshot(20, NOW, NOW, false);
    let lastSig = snapshotBroadcastSignature(current, null);
    const publishIfChanged = (next: Snapshot): boolean => {
      current = next;
      const sig = snapshotBroadcastSignature(next, null);
      if (sig === lastSig) return false;
      lastSig = sig;
      broadcastSnapshot(clients, next);
      return true;
    };

    const delta = await connect(`/api/events?${SNAPSHOT_DELTA_PARAM}=1`);
    await waitForClients(1);

    const first = await delta.next();
    expect(isSnapshotDeltaPatch(first.parsed)).toBe(false);
    let page = applyWireFrame(first.raw, null);
    expect(page).not.toBeNull();
    expect(page!.usage?.find((u) => u.provider === "claude")?.updatedAt).toBe(NOW);
    expect(page!.usage?.find((u) => u.provider === "claude")?.stale).toBe(false);

    // 1. Only frame-level generatedAt changes -> gate stays closed (no broadcast).
    expect(publishIfChanged({ ...current, generatedAt: NOW + 5_000 })).toBe(false);

    // 2. Usage read timestamp advances while usedPercent values stay identical -> gate MUST open!
    const t2 = NOW + 300_000;
    const nextUsageAdvance: Snapshot = {
      ...current,
      generatedAt: t2,
      usage: [
        makeUsage("claude", t2, 20, false),
        makeUsage("codex", NOW, 30, false),
        makeUsage("agy", NOW, 10, false),
      ],
    };
    expect(publishIfChanged(nextUsageAdvance)).toBe(true);

    const frame2 = await delta.next();
    expect(isSnapshotDeltaPatch(frame2.parsed)).toBe(true);
    const patch2 = frame2.parsed as SnapshotDeltaPatch;
    expect(patch2.usageUpsert).toHaveLength(1);
    expect(patch2.usageUpsert![0]!.provider).toBe("claude");
    expect(patch2.usageUpsert![0]!.updatedAt).toBe(t2);
    expect(patch2.usageUpsert![0]!.stale).toBe(false);

    page = applyWireFrame(frame2.raw, page);
    const fullAfter2 = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as Snapshot;
    expect(page).toEqual(snapshotForWire(fullAfter2));
    expect(page!.usage).toEqual(fullAfter2.usage);

    // 3. Claude source goes stale (>2h old) with same usedPercent -> gate MUST open and patch updates stale/headroom/note!
    const t3 = t2 + 7_201_000;
    const nextStale: Snapshot = {
      ...current,
      generatedAt: t3,
      usage: [
        makeUsage("claude", t2, 20, true),
        makeUsage("codex", NOW, 30, false),
        makeUsage("agy", NOW, 10, false),
      ],
    };
    expect(publishIfChanged(nextStale)).toBe(true);

    const frame3 = await delta.next();
    expect(isSnapshotDeltaPatch(frame3.parsed)).toBe(true);
    const patch3 = frame3.parsed as SnapshotDeltaPatch;
    expect(patch3.usageUpsert).toHaveLength(1);
    expect(patch3.usageUpsert![0]!.provider).toBe("claude");
    expect(patch3.usageUpsert![0]!.stale).toBe(true);
    expect(patch3.usageUpsert![0]!.headroom).toBeNull();
    expect(patch3.usageUpsert![0]!.note).toBe("reading is older than 2 hours");

    page = applyWireFrame(frame3.raw, page);
    const fullAfter3 = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as Snapshot;
    expect(page).toEqual(snapshotForWire(fullAfter3));
    expect(page!.usage).toEqual(fullAfter3.usage);
    expect(page!.usage?.find((u) => u.provider === "claude")?.stale).toBe(true);
    expect(page!.usage?.find((u) => u.provider === "claude")?.headroom).toBeNull();
  });

  it("cuts steady-state bytes by >80% vs triageDelta=1 and legacy streams while keeping page state identical and legacy clients untouched", async () => {
    const legacy = await connect("/api/events");
    const triageOnly = await connect(`/api/events?${TRIAGE_DELTA_PARAM}=1`);
    const patchClient = await connect(`/api/events?${TRIAGE_DELTA_PARAM}=1&${SNAPSHOT_DELTA_PARAM}=1`);
    await waitForClients(3);

    const legacyInit = await legacy.next();
    const triageInit = await triageOnly.next();
    const patchInit = await patchClient.next();

    // Legacy keeps clear orphan; triageDelta=1 and snapshotDelta=1 slim it out.
    expect(isSnapshotDeltaPatch(legacyInit.parsed)).toBe(false);
    expect((legacyInit.parsed as Snapshot).triage?.bySessionId["codex:orphan-clear"]).toBeDefined();
    expect((triageInit.parsed as Snapshot).triage?.bySessionId["codex:orphan-clear"]).toBeUndefined();
    expect((patchInit.parsed as Snapshot).triage?.bySessionId["codex:orphan-clear"]).toBeUndefined();
    expect(SNAPSHOT_REV_KEY in (patchInit.parsed as object)).toBe(true);
    expect(SNAPSHOT_REV_KEY in (triageInit.parsed as object)).toBe(false);
    expect(SNAPSHOT_REV_KEY in (legacyInit.parsed as object)).toBe(false);

    let patchPage = applyWireFrame(patchInit.raw, null);
    let triagePage = applyWireFrame(triageInit.raw, null);
    expect(patchPage).toEqual(snapshotForWire(current));
    expect(SNAPSHOT_REV_KEY in (patchPage as object)).toBe(false);

    let triageSteadyBytes = 0;
    let patchSteadyBytes = 0;
    let legacySteadyBytes = 0;

    // Simulate 8 steady-state updates (small changes to 1 agent, 1 triage entry, and usage timestamps).
    for (let step = 1; step <= 8; step++) {
      const t = NOW + step * 5_000;
      const agents = current.agents.map((a, idx) =>
        idx === step % 5 ? { ...a, lastActivityAt: t } : a,
      );
      const changedAgent = agents[step % 5]!;
      const sid = `codex:thread-${step % 5}`;
      const prevTriage = current.triage!;
      const updatedSession: SessionAttentionView = {
        ...prevTriage.bySessionId[sid]!,
        freshnessAt: t,
        latestAssistantAt: t,
        latestTurnAt: t,
        effectiveSeenAt: t,
      };
      const nextTriage: AttentionTriageSnapshot = {
        ...prevTriage,
        revision: step % 2 === 0 ? `rev-${step}` : prevTriage.revision,
        lastIndexedAt: t,
        byAgentKey: { ...prevTriage.byAgentKey, [changedAgent.key]: updatedSession },
        bySessionId: { ...prevTriage.bySessionId, [sid]: updatedSession },
      };
      const nextUsage = current.usage!.map((u) =>
        u.provider === "codex" ? { ...u, updatedAt: t } : u,
      );
      current = {
        ...current,
        generatedAt: t,
        agents,
        triage: nextTriage,
        usage: nextUsage,
      };
      broadcastSnapshot(clients, current);

      const lf = await legacy.next();
      const tf = await triageOnly.next();
      const pf = await patchClient.next();

      legacySteadyBytes += lf.bytes;
      triageSteadyBytes += tf.bytes;
      patchSteadyBytes += pf.bytes;

      // Legacy and triageDelta=1 never receive snapshotPatch frames.
      expect(isSnapshotDeltaPatch(lf.parsed)).toBe(false);
      expect(isSnapshotDeltaPatch(tf.parsed)).toBe(false);
      expect(TRIAGE_OMITTED_KEY in (lf.parsed as object)).toBe(false);

      // snapshotDelta=1 receives compact patch frames and stays strictly equal to full wire snapshot.
      expect(isSnapshotDeltaPatch(pf.parsed)).toBe(true);
      patchPage = applyWireFrame(pf.raw, patchPage);
      triagePage = applyWireFrame(tf.raw, triagePage);
      expect(patchPage).toEqual(snapshotForWire(current));
      expect(patchPage).toEqual(triagePage);
    }

    // Must drop steady-state bytes by at least 80% (in practice >95%).
    expect(patchSteadyBytes).toBeLessThan(triageSteadyBytes * 0.2);
    expect(patchSteadyBytes).toBeLessThan(legacySteadyBytes * 0.2);
  });

  it("returns null on revision gap, baseRev mismatch, or missing baseline, and recovers cleanly on reconnect", async () => {
    const stream = await connect(`/api/events?${SNAPSHOT_DELTA_PARAM}=1`);
    await waitForClients(1);

    const init = await stream.next();
    const baseline = applyWireFrame(init.raw, null);
    expect(baseline).not.toBeNull();
    const baseRev = snapshotRevisionOf(baseline)!;
    expect(baseRev).toBeGreaterThan(0);

    // Patch with no baseline returns null.
    const validPatch = diffSnapshotToPatch(baseline!, { ...baseline!, generatedAt: NOW + 10 }, baseRev, baseRev + 1);
    expect(applyWireFrame(JSON.stringify(validPatch), null)).toBeNull();

    // Gap (baseRev jumped ahead by 1) returns null.
    const gapPatch = diffSnapshotToPatch(baseline!, { ...baseline!, generatedAt: NOW + 20 }, baseRev + 1, baseRev + 2);
    expect(applyWireFrame(JSON.stringify(gapPatch), baseline)).toBeNull();

    // Non-advancing rev returns null.
    const sameRevPatch = diffSnapshotToPatch(baseline!, { ...baseline!, generatedAt: NOW + 30 }, baseRev, baseRev);
    expect(applyWireFrame(JSON.stringify(sameRevPatch), baseline)).toBeNull();

    // Reconnecting starts with a fresh full frame and allows subsequent patches to apply.
    stream.close();
    const reconnected = await connect(`/api/events?${SNAPSHOT_DELTA_PARAM}=1`);
    const freshInit = await reconnected.next();
    expect(isSnapshotDeltaPatch(freshInit.parsed)).toBe(false);
    let page = applyWireFrame(freshInit.raw, baseline);
    expect(page).toEqual(snapshotForWire(current));

    current = { ...current, generatedAt: NOW + 50, agents: [...current.agents, makeAgent(999, NOW + 50)] };
    broadcastSnapshot(clients, current);
    const nextFrame = await reconnected.next();
    expect(isSnapshotDeltaPatch(nextFrame.parsed)).toBe(true);
    page = applyWireFrame(nextFrame.raw, page);
    expect(page).toEqual(snapshotForWire(current));
    expect(page!.agents.some((a) => a.key === "codex-app:thread-999")).toBe(true);
  });

  it("handles agent add/remove/reorder, triage absent/present transitions, usage add/remove, extra field unsets, and legacy role normalization", () => {
    const s0 = snapshotForWire(makeLargeSnapshot(3, NOW));
    const rev0 = 10;
    const base = resolveWireFrame({ ...s0, [SNAPSHOT_REV_KEY]: rev0 }, null)!;

    // 1. Reorder agents, remove thread-1, add thread-99 with legacy role, remove triage, remove usage, unset localMachine.
    const s1: Snapshot = {
      generatedAt: NOW + 1000,
      agents: [
        s0.agents[2]!,
        { ...makeAgent(99, NOW + 1000), role: "orchestrator" as unknown as AgentView["role"] },
        s0.agents[0]!,
      ],
      health: s0.health,
      workstreams: [{ id: "ws-1", name: "AM", mainId: null, threadIds: [], orchestratorId: "id-0" }],
      ideas: [],
      peerHeldExchanges: [
        {
          id: "ex-1",
          exchangeId: "chain-1",
          workstreamId: "ws-1",
          edgeKey: "a::b",
          fromIdeaId: "a",
          toIdeaId: "b",
          fromIdeaName: "A",
          toIdeaName: "B",
          toAgentId: "id-0",
          wakeCount: 6,
          wakeLimit: 6,
          pausedRevision: 1,
          createdAt: NOW + 1000,
        },
      ],
    };
    const p1 = diffSnapshotToPatch(base, s1, rev0, rev0 + 1);
    const got1 = applyWireFrame(JSON.stringify(p1), base)!;
    expect(got1).not.toBeNull();
    expect(got1.agents.map((a) => a.key)).toEqual(["codex-app:thread-2", "codex-app:thread-99", "codex-app:thread-0"]);
    expect(got1.agents[1]!.role).toBe("coordinator");
    expect(got1.workstreams?.[0]?.coordinatorId).toBe("id-0");
    expect(got1.triage).toBeUndefined();
    expect(got1.usage).toBeUndefined();
    expect(got1.localMachine).toBeUndefined();
    expect(got1.peerHeldExchanges).toHaveLength(1);
    expect(SNAPSHOT_PATCH_KEY in (got1 as object)).toBe(false);

    // 2. Restore triage and empty usage, unset peerHeldExchanges.
    const s2: Snapshot = {
      ...got1,
      generatedAt: NOW + 2000,
      usage: [],
      triage: s0.triage,
    };
    delete s2.peerHeldExchanges;
    const p2 = diffSnapshotToPatch(got1, s2, rev0 + 1, rev0 + 2);
    const got2 = applyWireFrame(JSON.stringify(p2), got1)!;
    expect(got2).toEqual(s2);
  });
});
