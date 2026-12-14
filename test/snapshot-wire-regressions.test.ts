// Regressions for SSE wire triage fidelity, refresh-to-stream gating, and legacy-client compatibility:
// 1. Store-produced triage whose wire content changes (lastIndexedAt / freshnessAt) under an identical
//    revision must be sent in full, never masked by triageOmitted.
// 2. Refresh-to-stream broadcast gate (snapshotBroadcastSignature used by server/main.ts) must push
//    when only lastIndexedAt advances with identical agents and fixed revision.
// 3. Legacy clients on GET /api/snapshot and GET /api/events without triageDelta=1 (including tabs
//    left open across a server upgrade) always receive the complete unslimmed snapshot including
//    indexed clear orphan sessions, never triageOmitted.

import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { broadcastSnapshot, handleSnapshotRoute, snapshotBroadcastSignature } from "../server/snapshotWire.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { TRIAGE_DELTA_PARAM, TRIAGE_LAST_INDEXED_AT_KEY, TRIAGE_OMITTED_KEY, type WireFrame } from "../shared/wireFrame.ts";
import { applyWireFrame } from "../web/src/api.ts";

interface Stream {
  next(): Promise<WireFrame>;
  close(): void;
}

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-sse-reg-"));
  tmpDirs.push(dir);
  return dir;
}

function makeAgent(id: string, key: string, lastActivityAt: number): AgentView {
  return {
    id,
    key,
    source: "agy-app",
    kind: "agy",
    title: "Desktop chat",
    status: "idle",
    projects: [],
    lastActivityAt,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
  };
}

function codexRollout(threadId: string): string {
  return (
    [
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-12-05T10:00:00Z",
        payload: { id: threadId, cwd: "/tmp/proj" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-05T10:00:01Z",
        payload: {
          type: "item_completed",
          item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
        },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-05T10:00:02Z",
        payload: {
          type: "item_completed",
          item: { id: "a1", type: "agentMessage", content: [{ type: "text", text: "Done" }] },
        },
      }),
    ].join("\n") + "\n"
  );
}

let server: http.Server;
let port = 0;
let current: Snapshot;
const clients = new Set<http.ServerResponse>();
const openReqs: http.ClientRequest[] = [];

function connect(streamPath: string): Promise<Stream> {
  return new Promise((resolve) => {
    const frames: WireFrame[] = [];
    const waiters: Array<(f: WireFrame) => void> = [];
    let buf = "";
    const req = http.get({ host: "127.0.0.1", port, path: streamPath }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const raw = buf.slice(0, i + 2);
          buf = buf.slice(i + 2);
          if (!raw.startsWith("data: ")) continue;
          const f = JSON.parse(raw.slice(6)) as WireFrame;
          const w = waiters.shift();
          if (w) w(f);
          else frames.push(f);
        }
      });
      resolve({
        next: () => (frames.length > 0 ? Promise.resolve(frames.shift()!) : new Promise((r) => waiters.push(r))),
        close: () => req.destroy(),
      });
    });
    openReqs.push(req);
  });
}

async function waitForClients(n: number): Promise<void> {
  for (let i = 0; i < 100 && clients.size !== n; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(clients.size).toBe(n);
}

beforeEach(async () => {
  clients.clear();
  current = { generatedAt: 1, agents: [] } as unknown as Snapshot;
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
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race.
    }
  }
});

describe("SSE wire triage regressions", () => {
  it("sends full triage when store-produced lastIndexedAt and freshnessAt advance under the same revision", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(path.join(dir, "registry.db"));
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    await indexer.scanOnce();

    const t1 = 1_800_000_000_000;
    const agents1 = [makeAgent("a1", "agy-app:chat-1", t1)];
    const triage1 = reg.transcripts.triageSnapshot(agents1);
    current = { generatedAt: t1, agents: agents1, triage: triage1 } as unknown as Snapshot;

    // Delta-opted-in client connects and receives initial full triage.
    const stream = await connect(`/api/events?token=tok&${TRIAGE_DELTA_PARAM}=1`);
    await waitForClients(1);
    let page: Snapshot | null = applyWireFrame(JSON.stringify(await stream.next()), null);
    expect(triage1.lastIndexedAt).not.toBeNull();
    expect(page?.triage?.lastIndexedAt).toBe(triage1.lastIndexedAt);
    expect(page?.triage?.byAgentKey["agy-app:chat-1"]?.freshnessAt).toBe(t1);

    // Advance completed index time (real scanOnce after clock tick) AND agent activity without changing revision.
    await new Promise((r) => setTimeout(r, 15));
    await indexer.scanOnce();
    const t2 = t1 + 60_000;
    const agents2 = [makeAgent("a1", "agy-app:chat-1", t2)];
    const triage2 = reg.transcripts.triageSnapshot(agents2);

    // Confirm the store produced identical revision with updated lastIndexedAt and freshnessAt.
    expect(triage2.revision).toBe(triage1.revision);
    expect(triage2.lastIndexedAt).not.toBe(triage1.lastIndexedAt);
    expect(triage2.byAgentKey["agy-app:chat-1"]?.freshnessAt).toBe(t2);

    current = { generatedAt: t2, agents: agents2, triage: triage2 } as unknown as Snapshot;
    broadcastSnapshot(clients, current);

    const frame2 = await stream.next();
    expect(TRIAGE_OMITTED_KEY in frame2).toBe(false);
    expect(frame2.triage).toBeDefined();

    page = applyWireFrame(JSON.stringify(frame2), page);
    const freshSnapshot = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as Snapshot;

    // Connected page must match a fresh /api/snapshot on both lastIndexedAt and per-agent freshnessAt.
    expect(page?.triage?.lastIndexedAt).toBe(freshSnapshot.triage?.lastIndexedAt);
    expect(page?.triage?.byAgentKey["agy-app:chat-1"]?.freshnessAt).toBe(t2);
    expect(page?.triage?.byAgentKey["agy-app:chat-1"]?.freshnessAt).toBe(
      freshSnapshot.triage?.byAgentKey["agy-app:chat-1"]?.freshnessAt,
    );

    // Now broadcast again with the exact same wire triage (only outer generatedAt changes): omission applies.
    current = { generatedAt: t2 + 1000, agents: agents2, triage: triage2 } as unknown as Snapshot;
    broadcastSnapshot(clients, current);
    const frame3 = await stream.next();
    expect("triage" in frame3).toBe(false);
    expect(frame3[TRIAGE_OMITTED_KEY]).toBe(triage2.revision);
    page = applyWireFrame(JSON.stringify(frame3), page);
    expect(page?.triage?.lastIndexedAt).toBe(triage2.lastIndexedAt);
    expect(page?.triage?.byAgentKey["agy-app:chat-1"]?.freshnessAt).toBe(t2);
  });

  it("suppresses broadcasts on idle index passes for both client modes and carries fresh lastIndexedAt on delta omission frames", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(path.join(dir, "registry.db"));
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "2026", "12", "05", "rollout-idle.jsonl"), codexRollout("orphan-idle-1"));

    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    await indexer.scanOnce();

    const t1 = 1_800_000_000_000;
    const agents = [makeAgent("a1", "agy-app:chat-1", t1)];
    const triage1 = reg.transcripts.triageSnapshot(agents);
    current = { generatedAt: t1, agents, workstreams: [], triage: triage1 } as unknown as Snapshot;

    // Mirror server/main.ts refresh gate state.
    let snapshotBody = snapshotBroadcastSignature(current, null);
    const publishIfChanged = (next: Snapshot): boolean => {
      current = next;
      const body = snapshotBroadcastSignature(next, null);
      if (body === snapshotBody) return false;
      snapshotBody = body;
      broadcastSnapshot(clients, next);
      return true;
    };

    const legacy = await connect("/api/events?token=tok");
    const delta = await connect(`/api/events?token=tok&${TRIAGE_DELTA_PARAM}=1`);
    await waitForClients(2);

    const legacyFirst = await legacy.next();
    let deltaPage: Snapshot | null = applyWireFrame(JSON.stringify(await delta.next()), null);
    expect(legacyFirst.triage?.lastIndexedAt).toBe(triage1.lastIndexedAt);
    expect(deltaPage?.triage?.lastIndexedAt).toBe(triage1.lastIndexedAt);

    // Idle no-op scan advances ONLY lastIndexedAt: broadcast gate must stay closed for BOTH clients.
    await new Promise((r) => setTimeout(r, 15));
    await indexer.scanOnce();
    const triage2 = reg.transcripts.triageSnapshot(agents);
    expect(triage2.revision).toBe(triage1.revision);
    expect(triage2.lastIndexedAt).not.toBe(triage1.lastIndexedAt);

    expect(publishIfChanged({ generatedAt: t1 + 1000, agents, workstreams: [], triage: triage2 } as unknown as Snapshot)).toBe(false);

    // Next real non-triage change opens the gate: legacy gets full snapshot, delta gets omission frame with fresh lastIndexedAt (no session maps resent).
    const nextWorkstreams = [{ id: "ws-1", name: "Updated", mainId: null, threadIds: [] }];
    expect(
      publishIfChanged({ generatedAt: t1 + 2000, agents, workstreams: nextWorkstreams, triage: triage2 } as unknown as Snapshot),
    ).toBe(true);

    const legacyNext = await legacy.next();
    const deltaNext = await delta.next();
    expect(legacyNext.triage?.lastIndexedAt).toBe(triage2.lastIndexedAt);
    expect(legacyNext.triage?.bySessionId["codex:orphan-idle-1"]).toBeDefined();

    expect("triage" in deltaNext).toBe(false);
    expect(deltaNext[TRIAGE_OMITTED_KEY]).toBe(triage2.revision);
    expect(deltaNext[TRIAGE_LAST_INDEXED_AT_KEY]).toBe(triage2.lastIndexedAt);
    deltaPage = applyWireFrame(JSON.stringify(deltaNext), deltaPage);

    const freshSnapshot = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as Snapshot;
    expect(deltaPage?.triage?.lastIndexedAt).toBe(freshSnapshot.triage?.lastIndexedAt);
    expect(deltaPage?.triage?.lastIndexedAt).toBe(triage2.lastIndexedAt);
    expect(TRIAGE_LAST_INDEXED_AT_KEY in (deltaPage as object)).toBe(false);
  });

  it("preserves full unslimmed payloads (including indexed clear orphans) on GET /api/snapshot and legacy SSE without triageDelta=1", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(path.join(dir, "registry.db"));
    const codexDir = path.join(dir, "codex");
    const claudeDir = path.join(dir, "claude");
    fs.mkdirSync(path.join(codexDir, "2026", "12", "05"), { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    // Seed a real indexed clear orphan session (unlinked, idle, clear).
    fs.writeFileSync(path.join(codexDir, "2026", "12", "05", "rollout-orphan.jsonl"), codexRollout("orphan-clear-1"));
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir });
    const seed = await indexer.scanOnce();
    expect(seed.quietSeed).toBe(true);

    const now = 1_800_000_000_000;
    const agents = [makeAgent("a1", "agy-app:chat-1", now)];
    const triage = reg.transcripts.triageSnapshot(agents);
    expect(triage.bySessionId["codex:orphan-clear-1"]).toBeDefined();
    expect(triage.bySessionId["codex:orphan-clear-1"]!.state).toBe("clear");
    expect(triage.bySessionId["codex:orphan-clear-1"]!.agentKey).toBeNull();
    expect(triage.bySessionId["codex:orphan-clear-1"]!.turnInProgress).toBe(false);

    current = { generatedAt: now, agents, triage } as unknown as Snapshot;

    // Unconditional GET /api/snapshot keeps the indexed clear orphan intact.
    const standalone = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as WireFrame;
    expect(TRIAGE_OMITTED_KEY in standalone).toBe(false);
    expect(standalone.triage?.bySessionId["codex:orphan-clear-1"]).toBeDefined();

    // Legacy client connects without triageDelta=1 (e.g. tab open across server upgrade running old JS).
    const legacy = await connect("/api/events?token=tok");
    // Updated client connects with triageDelta=1 simultaneously.
    const delta = await connect(`/api/events?token=tok&${TRIAGE_DELTA_PARAM}=1`);
    await waitForClients(2);

    // Legacy initial frame keeps the indexed clear orphan; opted-in delta initial frame slims it out.
    const legacyFirst = await legacy.next();
    const deltaFirst = await delta.next();
    expect(TRIAGE_OMITTED_KEY in legacyFirst).toBe(false);
    expect(legacyFirst.triage?.bySessionId["codex:orphan-clear-1"]).toBeDefined();
    expect(deltaFirst.triage?.bySessionId["codex:orphan-clear-1"]).toBeUndefined();
    expect(deltaFirst.triage?.byAgentKey["agy-app:chat-1"]).toBeDefined();

    // Broadcast unchanged triage: legacy client keeps full unslimmed triage (with clear orphan), delta client gets omission.
    current = { generatedAt: now + 500, agents, triage } as unknown as Snapshot;
    broadcastSnapshot(clients, current);

    const legacySecond = await legacy.next();
    const deltaSecond = await delta.next();
    expect(TRIAGE_OMITTED_KEY in legacySecond).toBe(false);
    expect(legacySecond.triage?.bySessionId["codex:orphan-clear-1"]).toBeDefined();
    expect("triage" in deltaSecond).toBe(false);
    expect(deltaSecond[TRIAGE_OMITTED_KEY]).toBe(triage.revision);

    // Legacy tab reconnects across a server upgrade (plain /api/events?token=tok).
    legacy.close();
    await waitForClients(1);
    const legacyReconnected = await connect("/api/events?token=tok");
    await waitForClients(2);

    const reconFirst = await legacyReconnected.next();
    expect(TRIAGE_OMITTED_KEY in reconFirst).toBe(false);
    expect(reconFirst.triage?.bySessionId["codex:orphan-clear-1"]).toBeDefined();

    // Broadcast unchanged triage again: reconnected legacy client keeps full unslimmed triage, delta client still omits.
    current = { generatedAt: now + 1000, agents, triage } as unknown as Snapshot;
    broadcastSnapshot(clients, current);

    const reconSecond = await legacyReconnected.next();
    const deltaThird = await delta.next();
    expect(TRIAGE_OMITTED_KEY in reconSecond).toBe(false);
    expect(reconSecond.triage?.bySessionId["codex:orphan-clear-1"]).toBeDefined();
    expect("triage" in deltaThird).toBe(false);
    expect(deltaThird[TRIAGE_OMITTED_KEY]).toBe(triage.revision);
  });
});
