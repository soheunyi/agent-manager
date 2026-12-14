// Runtime tests of GET /api/snapshot and GET /api/events (server/snapshotWire.ts) over real HTTP/SSE,
// and of how the page reads the frames (shared/wireFrame.ts, web/src/api.ts).

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { broadcastSnapshot, handleSnapshotRoute } from "../server/snapshotWire.ts";
import { resolveWireFrame, TRIAGE_DELTA_PARAM, TRIAGE_OMITTED_KEY, type WireFrame } from "../shared/wireFrame.ts";
import type { AttentionTriageSnapshot, SessionAttentionView, Snapshot } from "../shared/types.ts";
import { applyWireFrame } from "../web/src/api.ts";

const NOW = 1_800_000_000_000;

function sess(sessionId: string, state: "unread" | "new" | "clear", agentKey: string | null = null): SessionAttentionView {
  return {
    sessionId,
    agentKey,
    coverage: "indexed",
    unreadCount: state === "unread" ? 1 : 0,
    hasNew: state === "new",
    state,
    latestAssistantSeq: 1,
    latestAssistantUid: null,
    humanSeenSeq: 0,
    freshnessAt: NOW,
    turnInProgress: false,
  };
}

function triage(revision: string): AttentionTriageSnapshot {
  const linked = sess("codex:linked", "clear", "codex-app:linked");
  return {
    revision,
    lastIndexedAt: NOW,
    indexing: false,
    byAgentKey: { "codex-app:linked": linked },
    bySessionId: {
      "codex:linked": linked,
      "codex:unread": sess("codex:unread", "unread"),
      "codex:orphan-clear": sess("codex:orphan-clear", "clear"),
    },
    totalUnread: 1,
    totalNew: 0,
  };
}

let current: Snapshot;
function snap(rev: string | null, generatedAt = NOW): Snapshot {
  return { generatedAt, agents: [], ...(rev ? { triage: triage(rev) } : {}) } as unknown as Snapshot;
}

let server: http.Server;
let port = 0;
const clients = new Set<http.ServerResponse>();
const open: http.ClientRequest[] = [];

beforeEach(async () => {
  current = snap("r1");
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
  for (const r of open.splice(0)) r.destroy();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

interface Stream {
  frames: WireFrame[];
  bytes: number[];
  next(): Promise<WireFrame>;
  close(): void;
}

function connect(): Promise<Stream> {
  return new Promise((resolve) => {
    const frames: WireFrame[] = [];
    const bytes: number[] = [];
    const waiters: Array<(f: WireFrame) => void> = [];
    let buf = "";
    const req = http.get({ host: "127.0.0.1", port, path: `/api/events?${TRIAGE_DELTA_PARAM}=1` }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const raw = buf.slice(0, i + 2);
          buf = buf.slice(i + 2);
          if (!raw.startsWith("data: ")) continue;
          const f = JSON.parse(raw.slice(6)) as WireFrame;
          bytes.push(Buffer.byteLength(raw));
          const w = waiters.shift();
          if (w) w(f);
          else frames.push(f);
        }
      });
      resolve({
        frames,
        bytes,
        next: () => (frames.length > 0 ? Promise.resolve(frames.shift()!) : new Promise((r) => waiters.push(r))),
        close: () => req.destroy(),
      });
    });
    open.push(req);
  });
}

const connected = async (n: number) => {
  for (let i = 0; i < 100 && clients.size < n; i++) await new Promise((r) => setTimeout(r, 5));
  expect(clients.size).toBe(n);
};

describe("GET /api/snapshot", () => {
  it("preserves the full unslimmed snapshot (including clear orphans) for standalone consumers", async () => {
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as WireFrame;
    expect(Object.keys(body.triage!.bySessionId).sort()).toEqual(["codex:linked", "codex:orphan-clear", "codex:unread"]);
    expect(Object.keys(body.triage!.byAgentKey)).toEqual(["codex-app:linked"]);
    expect(TRIAGE_OMITTED_KEY in body).toBe(false);
    // The server's own snapshot stays complete.
    expect(Object.keys(current.triage!.bySessionId)).toHaveLength(3);
  });

  it("stays complete after SSE connections have received omission frames", async () => {
    const s = await connect();
    await s.next();
    await connected(1);
    broadcastSnapshot(clients, snap("r1", NOW + 1));
    expect(TRIAGE_OMITTED_KEY in (await s.next())).toBe(true);
    current = snap("r1", NOW + 1);
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/snapshot`)).json()) as WireFrame;
    expect(body.triage?.revision).toBe("r1");
    expect(TRIAGE_OMITTED_KEY in body).toBe(false);
  });
});

describe("GET /api/events", () => {
  it("first frame of a new connection holds the complete page triage", async () => {
    const s = await connect();
    const f = await s.next();
    expect(TRIAGE_OMITTED_KEY in f).toBe(false);
    expect(Object.keys(f.triage!.byAgentKey)).toEqual(["codex-app:linked"]);
    expect(Object.keys(f.triage!.bySessionId).sort()).toEqual(["codex:linked", "codex:unread"]);
    expect(f.triage!.revision).toBe("r1");
    expect(f.triage!.totalUnread).toBe(1);
  });

  it("a later frame with the same revision leaves triage out and names the revision", async () => {
    const s = await connect();
    const first = await s.next();
    await connected(1);
    broadcastSnapshot(clients, snap("r1", NOW + 5));
    const f = await s.next();
    expect("triage" in f).toBe(false);
    expect(f[TRIAGE_OMITTED_KEY]).toBe("r1");
    expect(f.generatedAt).toBe(NOW + 5);
    expect(s.bytes[1]!).toBeLessThan(s.bytes[0]! / 2);
    expect(first.triage).toBeDefined();
  });

  it("a changed revision sends the complete triage again, then omits repeats of the new revision", async () => {
    const s = await connect();
    await s.next();
    await connected(1);
    broadcastSnapshot(clients, snap("r2"));
    const f2 = await s.next();
    expect(f2.triage?.revision).toBe("r2");
    expect(TRIAGE_OMITTED_KEY in f2).toBe(false);
    broadcastSnapshot(clients, snap("r2"));
    expect((await s.next())[TRIAGE_OMITTED_KEY]).toBe("r2");
    // Back to an older value is a change too.
    broadcastSnapshot(clients, snap("r1"));
    expect((await s.next()).triage?.revision).toBe("r1");
  });

  it("tracks the revision per connection: a reconnect or late page gets the full triage", async () => {
    const a = await connect();
    await a.next();
    await connected(1);
    broadcastSnapshot(clients, snap("r1"));
    expect(TRIAGE_OMITTED_KEY in (await a.next())).toBe(true);
    // Reconnect: a new connection, same revision, starts complete.
    const b = await connect();
    const bf = await b.next();
    expect(bf.triage?.revision).toBe("r1");
    await connected(2);
    broadcastSnapshot(clients, snap("r1"));
    expect(TRIAGE_OMITTED_KEY in (await a.next())).toBe(true);
    expect(TRIAGE_OMITTED_KEY in (await b.next())).toBe(true);
    // Revision change: both get it in full.
    broadcastSnapshot(clients, snap("r2"));
    expect((await a.next()).triage?.revision).toBe("r2");
    expect((await b.next()).triage?.revision).toBe("r2");
    // A connection that opens now at r2 is complete although the others already hold r2.
    current = snap("r2");
    const c = await connect();
    expect((await c.next()).triage?.revision).toBe("r2");
  });

  it("a snapshot without triage sends no marker, and the next triage is sent in full", async () => {
    const s = await connect();
    await s.next();
    await connected(1);
    broadcastSnapshot(clients, snap(null));
    const none = await s.next();
    expect("triage" in none).toBe(false);
    expect(TRIAGE_OMITTED_KEY in none).toBe(false);
    broadcastSnapshot(clients, snap("r1"));
    expect((await s.next()).triage?.revision).toBe("r1");
  });

  it("does not change the in-memory snapshot", async () => {
    const before = JSON.stringify(current);
    const s = await connect();
    await s.next();
    await connected(1);
    broadcastSnapshot(clients, current);
    await s.next();
    expect(JSON.stringify(current)).toBe(before);
  });
});

describe("the page applies frames", () => {
  it("a page that follows the stream always equals the complete wire snapshot", async () => {
    const s = await connect();
    await connected(1);
    let page: Snapshot | null = null;
    const apply = (f: WireFrame) => {
      page = applyWireFrame(JSON.stringify(f), page);
      return page;
    };
    expect(apply(await s.next())?.triage?.revision).toBe("r1");
    for (const rev of ["r1", "r1", "r2", "r2", "r1"]) {
      current = snap(rev, NOW + Math.random());
      broadcastSnapshot(clients, current);
      const got = apply(await s.next());
      expect(got?.triage?.revision).toBe(rev);
      expect(got?.triage?.byAgentKey).toEqual(triage(rev).byAgentKey);
      expect(Object.keys(got?.triage?.bySessionId ?? {}).sort()).toEqual(["codex:linked", "codex:unread"]);
      expect(got?.generatedAt).toBe(current.generatedAt);
      expect(TRIAGE_OMITTED_KEY in (got as object)).toBe(false);
    }
  });
});

describe("resolveWireFrame", () => {
  const prev = snap("r1");
  it("reuses the previous triage when the revision matches", () => {
    const out = resolveWireFrame({ generatedAt: 5, agents: [], [TRIAGE_OMITTED_KEY]: "r1" } as unknown as WireFrame, prev);
    expect(out?.triage).toBe(prev.triage);
    expect(out?.generatedAt).toBe(5);
    expect(TRIAGE_OMITTED_KEY in (out as object)).toBe(false);
  });
  it("returns null (reconnect) when it holds another revision or none", () => {
    const frame = { generatedAt: 5, agents: [], [TRIAGE_OMITTED_KEY]: "r9" } as unknown as WireFrame;
    expect(resolveWireFrame(frame, prev)).toBeNull();
    expect(resolveWireFrame(frame, null)).toBeNull();
    expect(resolveWireFrame(frame, snap(null))).toBeNull();
  });
  it("passes a frame with its own triage, or without any, through unchanged", () => {
    const full = resolveWireFrame(snap("r2") as WireFrame, prev);
    expect(full?.triage?.revision).toBe("r2");
    expect(resolveWireFrame(snap(null) as WireFrame, prev)?.triage).toBeUndefined();
  });
});
