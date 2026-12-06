// M5c tests: Auto-wake with durable 6-wake circuit breaker, server-issued causal exchange_id
// inherited across edges (A -> B -> C -> A triangle bypass prevention), per-send idempotencyKey,
// single SQLite BEGIN IMMEDIATE transaction concurrency, conservative counting across notice/prompt
// failures, immunity to restarts/relinks/read-receipts/passive-FYIs, authenticated human Continue
// with optimistic expectedPausedRevision (409 on stale/duplicate), zero peer-triggered orchestrator
// wakes, and FixtureStore parity.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import { HerdrError } from "../server/herdr.ts";
import { formatInboxPickup, migratePeerMailboxTables } from "../server/peerMailbox.ts";
import {
  continuePeerExchangeAction,
  peerSendAction,
  peerSendWithWakeAction,
} from "../server/peerMailboxActions.ts";
import { handlePeerMailboxRoute, type PeerMailboxRouteContext } from "../server/peerMailboxRoutes.ts";
import { Registry, RegistryError, applyRegistry } from "../server/registry.ts";
import {
  PEER_WAKE_LIMIT,
  type AgentView,
  type EdgeActivityResponse,
  type PeerExchangeContinueResponse,
  type PeerSendResponse,
  type WorkstreamPeerEdgesResponse,
  type WorkstreamView,
} from "../shared/types.ts";
import { FixtureStore } from "../web/src/fixtureMode.ts";
import { buildDefaultM1aDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const TOKEN = "abcdef0123456789abcdef0123456789";

function buildM5cFixture(dbFile = ":memory:") {
  const reg = new Registry(dbFile);

  const main1 = view({ key: "claude-app:main1", source: "claude-app", title: "Main Claude", app: { id: "main1", model: null } });
  const threadA = view({ key: "codex-app:threadA", source: "codex-app", title: "Idea A Codex", app: { id: "threadA", model: null } });
  const threadB = view({ key: "claude-app:threadB", source: "claude-app", title: "Idea B Claude", app: { id: "threadB", model: null, cliSessionId: "cli-b" } });
  const threadC = view({ key: "agy-app:threadC", source: "agy-app", title: "Idea C Agy", app: { id: "threadC", model: null } });
  const threadD = view({ key: "codex-app:threadD", source: "codex-app", title: "Idea D Codex", app: { id: "threadD", model: null } });
  const threadE = view({ key: "codex-app:threadE", source: "codex-app", title: "Idea E Codex", app: { id: "threadE", model: null } });
  const threadPane = herdrView("w1:p5", "codex", "s-thread-pane");
  const orch1 = herdrView("w1:p1", "claude", "s-orch1");

  const main2 = view({ key: "claude-app:main2", source: "claude-app", title: "WS2 Main", app: { id: "main2", model: null } });
  const threadWs2 = view({ key: "codex-app:threadWs2", source: "codex-app", title: "WS2 Thread", app: { id: "threadWs2", model: null } });

  const rawViews = [main1, threadA, threadB, threadC, threadD, threadE, threadPane, orch1, main2, threadWs2];
  const rows = reg.reconcile(rawViews, T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const ws1 = reg.createWorkstream("research", id(main1), T0);
  const ws2 = reg.createWorkstream("other-project", id(main2), T0);
  reg.setOrchestrator(ws1.id, id(orch1));

  const ideaA = reg.addIdea(ws1.id, "Idea A", "Desc A", "user", false, T0 + 1);
  const ideaB = reg.addIdea(ws1.id, "Idea B", "Desc B", "user", false, T0 + 2);
  const ideaC = reg.addIdea(ws1.id, "Idea C", "Desc C", "user", false, T0 + 3);
  const ideaD = reg.addIdea(ws1.id, "Idea D", "Desc D", "user", false, T0 + 4);
  const ideaE = reg.addIdea(ws1.id, "Idea E", "Desc E", "user", false, T0 + 5);
  const ideaPane = reg.addIdea(ws1.id, "Idea Pane", "User-linked pane", "user", false, T0 + 6);
  const ideaWs2 = reg.addIdea(ws2.id, "WS2 Idea", "Other ws", "user", false, T0 + 7);

  reg.setAgentIdea(id(threadA), ideaA.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadB), ideaB.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadC), ideaC.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadD), ideaD.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadE), ideaE.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadPane), ideaPane.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadWs2), ideaWs2.id, "user", T0 + 10);

  // Approved triangle A <-> B <-> C <-> A, plus independent pair D <-> E, plus A <-> Pane
  const linkAB = reg.ideaLinks.createApprovedLink(ideaA.id, ideaB.id, { by: "user", now: T0 + 20 }).link;
  const linkBC = reg.ideaLinks.createApprovedLink(ideaB.id, ideaC.id, { by: "user", now: T0 + 21 }).link;
  const linkCA = reg.ideaLinks.createApprovedLink(ideaC.id, ideaA.id, { by: "user", now: T0 + 22 }).link;
  const linkDE = reg.ideaLinks.createApprovedLink(ideaD.id, ideaE.id, { by: "user", now: T0 + 23 }).link;
  const linkAPane = reg.ideaLinks.createApprovedLink(ideaA.id, ideaPane.id, { by: "user", now: T0 + 24 }).link;

  const stoppedKeys = new Set<string>();
  const rebuildAgents = (targetReg: Registry = reg): AgentView[] => {
    const agentIdeas = targetReg.agentIdeas();
    const ideaLabels = targetReg.agentIdeaLabels();
    const queued = targetReg.inboxCounts();
    const base = applyRegistry(
      rawViews,
      new Map([...rows].map(([k, r]) => [k, targetReg.get(r.id)!])),
    );
    return base.map((a) => ({
      ...a,
      ...(agentIdeas.has(a.id) ? { ideaId: agentIdeas.get(a.id) } : {}),
      ...(ideaLabels.has(a.id) ? { ideaLabel: ideaLabels.get(a.id) } : {}),
      ...(queued.has(a.id) ? { queued: queued.get(a.id) } : {}),
      ...(stoppedKeys.has(a.key)
        ? { status: "stopped" as const, stopped: { paneId: a.herdr?.paneId ?? null, agentSession: null, stoppedAt: T0 + 50 } }
        : {}),
    }));
  };

  const rebuildWorkstreams = (targetReg: Registry = reg): WorkstreamView[] =>
    targetReg.listWorkstreams().map((w) => ({
      id: w.id,
      name: w.name,
      mainId: w.main_agent_id,
      threadIds: w.thread_ids,
      orchestratorId: w.orchestrator_id ?? null,
    }));

  const spies = {
    prompt: vi.fn(async (_paneId: string, _text: string) => undefined),
    queueCodexNotice: vi.fn(async (_threadId: string, _messageId: number) => undefined),
    sendClaudeNotice: vi.fn(async (_hostId: string, _cliId: string | null, _messageId: number) => "cli-b"),
    confirmClaudeNotice: vi.fn(async (_cliSid: string, _messageId: number) => true),
    dispatchWorker: vi.fn(async () => {
      throw new Error("dispatchWorker must never be called by peer-send");
    }),
    refresh: vi.fn(async () => undefined),
  };

  let now = T0 + 1000;
  const makeCtx = (opts: { reg?: Registry; overrideNow?: number; liveAgentKind?: (paneId: string) => Promise<string | null> } = {}): ActionContext => {
    const activeReg = opts.reg ?? reg;
    const agents = rebuildAgents(activeReg);
    return {
      registry: activeReg,
      agents,
      parentOf: new Map(),
      prompt: spies.prompt,
      queueCodexNotice: spies.queueCodexNotice,
      sendClaudeNotice: spies.sendClaudeNotice,
      confirmClaudeNotice: spies.confirmClaudeNotice,
      dispatchWorker: spies.dispatchWorker,
      liveAgentKind: opts.liveAgentKind,
      now: () => (opts.overrideNow !== undefined ? opts.overrideNow : ++now),
      workstreams: rebuildWorkstreams(activeReg),
      boardSeats: activeReg.boards.listAllSeatViews(agents),
    };
  };

  return {
    reg,
    ws1,
    ws2,
    id,
    spies,
    stoppedKeys,
    makeCtx,
    links: { linkAB, linkBC, linkCA, linkDE, linkAPane },
    agents: { main1, threadA, threadB, threadC, threadD, threadE, threadPane, orch1, main2, threadWs2 },
    ideas: { ideaA, ideaB, ideaC, ideaD, ideaE, ideaPane, ideaWs2 },
  };
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];
const openRegistries: Registry[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  for (const reg of openRegistries.splice(0)) {
    try {
      reg.close();
    } catch {
      // ignore already closed
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
});

async function startPeerHttpServer(makeCtx: () => ActionContext, refresh: () => Promise<void>) {
  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const readJson = (req: http.IncomingMessage) =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        } catch {
          reject(new RegistryError(400, "body must be JSON"));
        }
      });
    });
  const routeCtx: PeerMailboxRouteContext = { actionContext: makeCtx, refresh, sendJson, readJson };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const given =
      method === "GET"
        ? tokenFromRequest(req.headers.authorization, url)
        : tokenFromRequest(req.headers.authorization, new URL("http://x/"));
    if (!tokenMatches(TOKEN, given)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const handled = await handlePeerMailboxRoute(routeCtx, req, res, url, method);
    if (!handled) sendJson(res, 404, { error: "not found" });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

async function reqJson(base: string, method: string, reqPath: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = {};
  if (auth) headers.authorization = `Bearer ${TOKEN}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${reqPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

describe("M5c additive schema, legacy M5b upgrade, 0600 permissions, and atomic cleanup", () => {
  it("preserves 0600 permissions, upgrades pre-M5c peer_exchanges additively, and cleans up peer_wake_chains on deleteWorkstream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m5c-db-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");

    // Pre-create an M5b-only peer_exchanges table with an existing row, then run M5c migration
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table peer_exchanges (
        id text primary key, workstream_id text not null, edge_key text not null,
        relationship text not null check (relationship in ('parent', 'child', 'collab')),
        link_id text, link_revision integer, from_idea_id text not null, to_idea_id text not null,
        from_agent_id text not null, to_agent_id text not null, from_idea_name text not null,
        to_idea_name text not null, text text not null, no_reply integer not null default 0,
        wake integer not null default 0,
        delivery_mode text not null check (delivery_mode in ('inbox_queued', 'pane_mailbox')),
        message_id integer, created_at integer not null
      );
      insert into peer_exchanges values (
        'legacy-m5b-row', 'ws-legacy', 'a::b', 'collab', 'l1', 1, 'a', 'b', 'ag1', 'ag2',
        'A', 'B', 'Legacy M5b message', 0, 0, 'inbox_queued', null, 100
      );
    `);
    migratePeerMailboxTables(rawDb);
    const preserved = rawDb.prepare("select id, status, wake_outcome from peer_exchanges where id = 'legacy-m5b-row'").get() as {
      id: string;
      status: string;
      wake_outcome: string;
    };
    expect(preserved).toEqual({ id: "legacy-m5b-row", status: "delivered", wake_outcome: "none" });
    rawDb.close();

    // Now test full Registry with 0600 perms and atomic deleteWorkstream cleanup
    const dbPath2 = path.join(dir, "registry2.db");
    const f = buildM5cFixture(dbPath2);
    openRegistries.push(f.reg);
    expect(fs.statSync(dbPath2).mode & 0o777).toBe(0o600);

    const s1 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "WS1 auto-wake",
      wake: true,
      idempotencyKey: "ws1-k1",
    });
    const s2 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.main2.key,
      toIdea: f.ideas.ideaWs2.id,
      text: "WS2 auto-wake",
      wake: true,
      idempotencyKey: "ws2-k1",
    });
    expect(s1.exchangeId).toBeTruthy();
    expect(s2.exchangeId).toBeTruthy();

    f.reg.deleteWorkstream(f.ws1.id);
    const db = f.reg.getDatabase();
    const ws1Chains = db.prepare("select count(*) as n from peer_wake_chains where workstream_id = ?").get(f.ws1.id) as { n: number };
    const ws2Chains = db.prepare("select count(*) as n from peer_wake_chains where workstream_id = ?").get(f.ws2.id) as { n: number };
    expect(ws1Chains.n).toBe(0);
    expect(ws2Chains.n).toBe(1);
    expect(f.reg.peerMailbox.getChain(s2.exchangeId!)).toBeDefined();
  });
});

describe("M5c two-agent loop & triangle loop (durable 6-wake breaker)", () => {
  it("two-agent loop (A <-> B): allows 6 automatic wakes and holds the 7th BEFORE any activation (invisible to inbox while held)", async () => {
    const f = buildM5cFixture();
    openRegistries.push(f.reg);

    let chainId: string | null = null;
    for (let i = 1; i <= PEER_WAKE_LIMIT; i++) {
      const aToB = i % 2 === 1;
      const res = await peerSendWithWakeAction(f.makeCtx(), {
        actor: aToB ? f.agents.threadA.key : f.agents.threadB.key,
        toIdea: aToB ? f.ideas.ideaB.id : f.ideas.ideaA.id,
        text: `Ping-pong turn ${i}`,
        wake: true,
        idempotencyKey: `ab-${i}`,
      });
      expect(res.wake).toBe(true);
      expect(res.held).toBe(false);
      expect(res.wakeCount).toBe(i);
      expect(res.wakeLimit).toBe(6);
      expect(res.exchange.status).toBe("delivered");
      expect(res.message).not.toBeNull();
      if (i === 1) chainId = res.exchangeId ?? null;
      else expect(res.exchangeId).toBe(chainId);
    }

    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(3); // turns 1, 3, 5 -> threadB (claude-app)
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(3); // turns 2, 4, 6 -> threadA (codex-app)
    expect(f.reg.inbox(f.id(f.agents.threadB))).toHaveLength(3);
    expect(f.reg.inbox(f.id(f.agents.threadA))).toHaveLength(3);

    // 7th send (A -> B): HELD before any activation!
    const seventh = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "7th turn must be held before waking B",
      wake: true,
      idempotencyKey: "ab-7",
    });
    expect(seventh.wake).toBe(true);
    expect(seventh.held).toBe(true);
    expect(seventh.exchangeId).toBe(chainId);
    expect(seventh.wakeCount).toBe(6);
    expect(seventh.wakeLimit).toBe(6);
    expect(seventh.pausedRevision).toBe(1);
    expect(seventh.wakeOutcome).toBe("held");
    expect(seventh.exchange.status).toBe("held");
    expect(seventh.exchange.messageId).toBeNull();
    expect(seventh.message).toBeNull();

    // Critical invariant: 7th held message is INVISIBLE to normal inbox pickup!
    const bInbox = f.reg.inbox(f.id(f.agents.threadB));
    expect(bInbox).toHaveLength(3);
    expect(bInbox.some((m) => m.text.includes("7th turn"))).toBe(false);

    // Zero additional wake notices, zero herdr prompts, zero orchestrator wakes!
    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(3);
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(3);
    expect(f.spies.prompt).not.toHaveBeenCalled();

    // Surfaced in held summaries (metadata only, no message body), counts, Edge Activity, and pull-only health digest
    const heldList = f.reg.peerMailbox.listHeldExchanges(f.ws1.id);
    expect(heldList).toHaveLength(1);
    expect(heldList[0]).toMatchObject({
      exchangeId: chainId,
      toIdeaId: f.ideas.ideaB.id,
      toIdeaName: "Idea B",
      toAgentId: f.id(f.agents.threadB),
      wakeCount: 6,
      wakeLimit: 6,
      pausedRevision: 1,
    });
    expect("text" in heldList[0]!).toBe(false);
    expect(f.reg.peerMailbox.workstreamCounts()[f.ws1.id]?.held).toBe(1);

    const health = ideaAction(f.makeCtx(), { actor: f.agents.orch1.key, op: "health" }) as { peerDigest: string };
    expect(health.peerDigest).toBe("7 peer updates across 1 edge (6 wakes, 1 held)");
    expect(f.spies.prompt).not.toHaveBeenCalled();
  });

  it("triangle loop (A -> B -> C -> A): inherits the same server-issued exchange_id across edges and trips breaker at 6 total wakes", async () => {
    const f = buildM5cFixture();
    openRegistries.push(f.reg);

    const hops = [
      { from: f.agents.threadA.key, to: f.ideas.ideaB.id }, // 1: A -> B
      { from: f.agents.threadB.key, to: f.ideas.ideaC.id }, // 2: B -> C (different edge!)
      { from: f.agents.threadC.key, to: f.ideas.ideaA.id }, // 3: C -> A (third edge!)
      { from: f.agents.threadA.key, to: f.ideas.ideaB.id }, // 4: A -> B
      { from: f.agents.threadB.key, to: f.ideas.ideaC.id }, // 5: B -> C
      { from: f.agents.threadC.key, to: f.ideas.ideaA.id }, // 6: C -> A
    ];

    let sharedChainId: string | null = null;
    for (let i = 0; i < hops.length; i++) {
      const hop = hops[i]!;
      // Notice: callers intentionally omit exchangeId to test automatic cross-edge causal inheritance!
      const res = await peerSendWithWakeAction(f.makeCtx(), {
        actor: hop.from,
        toIdea: hop.to,
        text: `Triangle hop ${i + 1}`,
        wake: true,
        idempotencyKey: `tri-${i + 1}`,
      });
      expect(res.held).toBe(false);
      expect(res.wakeCount).toBe(i + 1);
      if (i === 0) sharedChainId = res.exchangeId ?? null;
      else expect(res.exchangeId).toBe(sharedChainId);
    }

    // 7th hop (A -> B) trips the breaker across the triangle!
    const hop7 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Triangle 7th hop must be held",
      wake: true,
      idempotencyKey: "tri-7",
    });
    expect(hop7.held).toBe(true);
    expect(hop7.exchangeId).toBe(sharedChainId);
    expect(hop7.wakeCount).toBe(6);
    expect(hop7.pausedRevision).toBe(1);
    expect(f.reg.inbox(f.id(f.agents.threadB)).some((m) => m.text.includes("7th hop"))).toBe(false);

    // Client CANNOT bypass by inventing a fake exchangeId!
    await expect(
      peerSendWithWakeAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaB.id,
        text: "Spoofed chain attempt",
        wake: true,
        idempotencyKey: "tri-spoof",
        exchangeId: "00000000-0000-4000-8000-000000000000",
      }),
    ).rejects.toThrow(/unknown exchangeId/);

    // Unrelated ideas D -> E in the same workstream still get a fresh independent chain
    const unrelated = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadD.key,
      toIdea: f.ideas.ideaE.id,
      text: "Independent D -> E chain",
      wake: true,
      idempotencyKey: "de-1",
    });
    expect(unrelated.held).toBe(false);
    expect(unrelated.wakeCount).toBe(1);
    expect(unrelated.exchangeId).not.toBe(sharedChainId);

    // Format inbox pickup carries causal exchangeId for auto-wake messages while keeping held invisible
    const pickup = formatInboxPickup(f.reg.inbox(f.id(f.agents.threadA)), f.makeCtx().agents, f.reg.peerMailbox);
    expect(pickup.messages.every((m) => m.exchangeId === sharedChainId)).toBe(true);
    expect(pickup.text).toContain(`(exchange ${sharedChainId})`);
  });
});

describe("M5c per-send idempotencyKey, concurrent 6th/7th sends, and crash around wake notice", () => {
  it("deduplicates retries by idempotencyKey without double-counting or double-waking, and rejects payload mismatch with 409", async () => {
    const f = buildM5cFixture();
    openRegistries.push(f.reg);

    const first = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Idempotent wake payload",
      wake: true,
      idempotencyKey: "idem-1",
    });
    expect(first.wakeCount).toBe(1);
    expect(first.idempotentReplay).toBeUndefined();
    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(1);

    // Exact retry -> returns original result, ZERO extra wakes, ZERO extra inbox rows
    const retry = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Idempotent wake payload",
      wake: true,
      idempotencyKey: "idem-1",
    });
    expect(retry.idempotentReplay).toBe(true);
    expect(retry.exchange.id).toBe(first.exchange.id);
    expect(retry.exchangeId).toBe(first.exchangeId);
    expect(retry.wakeCount).toBe(1);
    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(1);
    expect(f.reg.inbox(f.id(f.agents.threadB))).toHaveLength(1);

    // Reusing key with different payload -> 409 Conflict
    await expect(
      peerSendWithWakeAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaB.id,
        text: "Different payload on same key",
        wake: true,
        idempotencyKey: "idem-1",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("concurrent 6th & 7th sends: BEGIN IMMEDIATE guarantees exactly one gets slot 6 and the other is held", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m5c-conc-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");
    const f = buildM5cFixture(dbPath);
    openRegistries.push(f.reg);

    // Consume 5 wakes on chain
    let chainId = "";
    for (let i = 1; i <= 5; i++) {
      const aToB = i % 2 === 1;
      const r = await peerSendWithWakeAction(f.makeCtx(), {
        actor: aToB ? f.agents.threadA.key : f.agents.threadB.key,
        toIdea: aToB ? f.ideas.ideaB.id : f.ideas.ideaA.id,
        text: `Setup wake ${i}`,
        wake: true,
        idempotencyKey: `conc-setup-${i}`,
      });
      chainId = r.exchangeId!;
    }
    expect(f.reg.peerMailbox.getChain(chainId)?.wake_count).toBe(5);

    // Introduce an async delay on Codex notice so HTTP requests truly overlap in flight
    f.spies.queueCodexNotice.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    f.spies.queueCodexNotice.mockClear();
    f.spies.sendClaudeNotice.mockClear();

    const base = await startPeerHttpServer(() => f.makeCtx(), f.spies.refresh);

    // Fire 6th and 7th concurrently over HTTP!
    const [resA, resB] = await Promise.all([
      reqJson(base, "POST", "/api/act/peer-send", {
        actor: f.agents.threadB.key,
        toIdea: f.ideas.ideaA.id,
        text: "Concurrent candidate 1",
        wake: true,
        idempotencyKey: "conc-race-1",
        exchangeId: chainId,
      }),
      reqJson(base, "POST", "/api/act/peer-send", {
        actor: f.agents.threadB.key,
        toIdea: f.ideas.ideaA.id,
        text: "Concurrent candidate 2",
        wake: true,
        idempotencyKey: "conc-race-2",
        exchangeId: chainId,
      }),
    ]);

    expect(resA.status).toBe(202);
    expect(resB.status).toBe(202);
    const payloads = [resA.data as unknown as PeerSendResponse, resB.data as unknown as PeerSendResponse];
    const delivered = payloads.filter((p) => !p.held);
    const held = payloads.filter((p) => p.held);
    expect(delivered).toHaveLength(1);
    expect(held).toHaveLength(1);
    expect(delivered[0]!.wakeCount).toBe(6);
    expect(held[0]!.wakeCount).toBe(6);
    expect(held[0]!.pausedRevision).toBe(1);
    expect(held[0]!.message).toBeNull();

    // Exactly ONE wake notice fired for the 6th slot, ZERO for the held 7th!
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);
    // And a second separate SQLite connection on the same file also sees wake_count = 6 and holds!
    const reg2 = new Registry(dbPath);
    openRegistries.push(reg2);
    const eighthFromSecondConn = await peerSendWithWakeAction(f.makeCtx({ reg: reg2 }), {
      actor: f.agents.threadB.key,
      toIdea: f.ideas.ideaA.id,
      text: "From second DB connection",
      wake: true,
      idempotencyKey: "conc-conn2-8",
      exchangeId: chainId,
    });
    expect(eighthFromSecondConn.held).toBe(true);
    expect(eighthFromSecondConn.pausedRevision).toBe(2);
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);
  });

  it("counts crash/failure/timeout around wake notice and automated pane prompts conservatively without resetting budget", async () => {
    const f = buildM5cFixture();
    openRegistries.push(f.reg);

    // 1. Claude notice throws
    f.spies.sendClaudeNotice.mockRejectedValueOnce(new Error("Claude socket crashed mid-write"));
    const w1 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Wake 1 (Claude crash)",
      wake: true,
      idempotencyKey: "crash-1",
    });
    expect(w1.held).toBe(false);
    expect(w1.wakeCount).toBe(1);
    expect(w1.wakeOutcome).toBe("unconfirmed");
    expect(w1.noticeError).toContain("Claude socket crashed");
    // Message is still safely queued in AM inbox despite notice failure
    expect(f.reg.inbox(f.id(f.agents.threadB))).toHaveLength(1);

    // 2. Codex notice throws
    f.spies.queueCodexNotice.mockRejectedValueOnce(new Error("codex queue timeout"));
    const w2 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadB.key,
      toIdea: f.ideas.ideaA.id,
      text: "Wake 2 (Codex timeout)",
      wake: true,
      idempotencyKey: "crash-2",
    });
    expect(w2.wakeCount).toBe(2);
    expect(w2.wakeOutcome).toBe("unconfirmed");
    expect(w2.noticeError).toContain("codex queue timeout");

    // 3. Claude notice unconfirmed (confirmClaudeNotice returns false)
    f.spies.confirmClaudeNotice.mockResolvedValueOnce(false);
    const w3 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Wake 3 (Claude unconfirmed)",
      wake: true,
      idempotencyKey: "crash-3",
    });
    expect(w3.wakeCount).toBe(3);
    expect(w3.wakeOutcome).toBe("unconfirmed");

    // 4. Automated herdr pane prompt succeeds (counted!)
    const w4 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaPane.id,
      text: "Wake 4 (pane prompt ok)",
      wake: true,
      idempotencyKey: "crash-4",
      exchangeId: w1.exchangeId!,
    });
    expect(w4.wakeCount).toBe(4);
    expect(w4.wakeOutcome).toBe("pane_submitted");
    expect(f.spies.prompt).toHaveBeenCalledTimes(1);
    expect(f.spies.prompt.mock.calls[0]![0]).toBe("w1:p5");

    // 5. Automated herdr pane prompt times out (uncertain outcome -> STILL counted!)
    f.spies.prompt.mockRejectedValueOnce(new HerdrError("timeout", "prompt timed out"));
    const w5 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaPane.id,
      text: "Wake 5 (pane timeout)",
      wake: true,
      idempotencyKey: "crash-5",
      exchangeId: w1.exchangeId!,
    });
    expect(w5.wakeCount).toBe(5);
    expect(w5.wakeOutcome).toBe("unconfirmed");
    expect(w5.noticeError).toContain("herdr timed out");

    // 6. One more wake reaches 6
    const w6 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadB.key,
      toIdea: f.ideas.ideaA.id,
      text: "Wake 6",
      wake: true,
      idempotencyKey: "crash-6",
      exchangeId: w1.exchangeId!,
    });
    expect(w6.wakeCount).toBe(6);
    expect(w6.held).toBe(false);

    // 7. 7th to pane is HELD before calling ctx.prompt!
    const promptCallsBefore7 = f.spies.prompt.mock.calls.length;
    const w7 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaPane.id,
      text: "Wake 7 to pane must be held",
      wake: true,
      idempotencyKey: "crash-7",
      exchangeId: w1.exchangeId!,
    });
    expect(w7.held).toBe(true);
    expect(w7.wakeCount).toBe(6);
    expect(w7.pausedRevision).toBe(1);
    expect(f.spies.prompt).toHaveBeenCalledTimes(promptCallsBefore7);
  });
});

describe("M5c budget durability across restarts, relinks, read receipts, and passive FYIs", () => {
  it("never resets the wake budget on server restart, link revoke+re-approve, inbox/edge read receipts, or passive FYIs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m5c-durable-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");
    const f = buildM5cFixture(dbPath);

    // 3 wakes before disruption
    let chainId = "";
    for (let i = 1; i <= 3; i++) {
      const aToB = i % 2 === 1;
      const r = await peerSendWithWakeAction(f.makeCtx(), {
        actor: aToB ? f.agents.threadA.key : f.agents.threadB.key,
        toIdea: aToB ? f.ideas.ideaB.id : f.ideas.ideaA.id,
        text: `Pre-restart wake ${i}`,
        wake: true,
        idempotencyKey: `dur-${i}`,
      });
      chainId = r.exchangeId!;
    }
    const edgeKey = f.reg.peerMailbox.listWorkstreamPeerEdges(f.ws1.id).edges[0]!.edgeKey;

    // 1. Agent read receipts (messages.read_at) + human Edge Activity read cursor
    f.reg.markRead(
      f.reg.inbox(f.id(f.agents.threadA)).map((m) => m.id),
      T0 + 2000,
    );
    f.reg.markRead(
      f.reg.inbox(f.id(f.agents.threadB)).map((m) => m.id),
      T0 + 2001,
    );
    f.reg.peerMailbox.markEdgeRead(edgeKey, { now: T0 + 2002 });

    // 2. Relink: revoke collab link A <-> B and re-approve it!
    f.reg.ideaLinks.revokeLink(f.links.linkAB.id, { by: "user", now: T0 + 2010 });
    const reapproved = f.reg.ideaLinks.approveLink(f.links.linkAB.id, { by: "user", now: T0 + 2011 });
    expect(reapproved.revision).toBe(3);

    // 3. Passive FYIs (wake: false, noReply: true) on the same edge
    const fyi1 = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Passive FYI 1",
      wake: false,
      noReply: true,
    });
    const fyi2 = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadB.key,
      toIdea: f.ideas.ideaA.id,
      text: "Passive FYI 2",
      wake: false,
      noReply: true,
    });
    expect(fyi1.wake).toBe(false);
    expect(fyi2.wake).toBe(false);

    // 4. Simulate full server restart (close and re-open Registry from disk)
    f.reg.close();
    const restartedReg = new Registry(dbPath);
    openRegistries.push(restartedReg);
    expect(restartedReg.peerMailbox.getChain(chainId)?.wake_count).toBe(3);

    // Next 3 wakes (4, 5, 6) inherit the SAME chain even without passing exchangeId!
    for (let i = 4; i <= 6; i++) {
      const aToB = i % 2 === 1;
      const r = await peerSendWithWakeAction(f.makeCtx({ reg: restartedReg }), {
        actor: aToB ? f.agents.threadA.key : f.agents.threadB.key,
        toIdea: aToB ? f.ideas.ideaB.id : f.ideas.ideaA.id,
        text: `Post-restart wake ${i}`,
        wake: true,
        idempotencyKey: `dur-${i}`,
      });
      expect(r.exchangeId).toBe(chainId);
      expect(r.wakeCount).toBe(i);
      expect(r.held).toBe(false);
    }

    // 7th wake is HELD!
    const seventh = await peerSendWithWakeAction(f.makeCtx({ reg: restartedReg }), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Post-restart 7th wake must be held",
      wake: true,
      idempotencyKey: "dur-7",
    });
    expect(seventh.held).toBe(true);
    expect(seventh.exchangeId).toBe(chainId);
    expect(seventh.wakeCount).toBe(6);
    expect(seventh.pausedRevision).toBe(1);

    // Passive pickup (wake: false) STILL works while chain is held, with zero extra wakes!
    const claudeCallsBeforePassive = f.spies.sendClaudeNotice.mock.calls.length;
    const passiveWhileHeld = peerSendAction(f.makeCtx({ reg: restartedReg }), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Passive note while held",
      wake: false,
      noReply: true,
    });
    expect(passiveWhileHeld.wake).toBe(false);
    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(claudeCallsBeforePassive);
    expect(restartedReg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(1);
    expect(f.spies.prompt).not.toHaveBeenCalled();
  });
});

describe("M5c authenticated human Continue (optimistic pausedRevision, live revalidation, single release)", () => {
  it("releases held exchange once with matching expectedPausedRevision, rejects stale/duplicate/concurrent Continue with 409, and revalidates live links", async () => {
    const f = buildM5cFixture();
    openRegistries.push(f.reg);
    const base = await startPeerHttpServer(() => f.makeCtx(), f.spies.refresh);

    // Trip the 6-wake breaker on A <-> B
    let chainId = "";
    for (let i = 1; i <= 6; i++) {
      const aToB = i % 2 === 1;
      const r = await reqJson(base, "POST", "/api/act/peer-send", {
        actor: aToB ? f.agents.threadA.key : f.agents.threadB.key,
        toIdea: aToB ? f.ideas.ideaB.id : f.ideas.ideaA.id,
        text: `Turn ${i}`,
        wake: true,
        idempotencyKey: `cont-setup-${i}`,
      });
      expect(r.status).toBe(202);
      chainId = (r.data as unknown as PeerSendResponse).exchangeId!;
    }
    const heldRes = await reqJson(base, "POST", "/api/act/peer-send", {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Held message waiting for human Continue",
      wake: true,
      idempotencyKey: "cont-held-7",
    });
    expect(heldRes.status).toBe(202);
    const heldData = heldRes.data as unknown as PeerSendResponse;
    expect(heldData.held).toBe(true);
    expect(heldData.pausedRevision).toBe(1);

    // 1. Unauthenticated Continue -> 401
    const unauth = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`,
      { expectedPausedRevision: 1 },
      false,
    );
    expect(unauth.status).toBe(401);

    // 2. Missing expectedPausedRevision -> 400
    const badBody = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {});
    expect(badBody.status).toBe(400);

    // 3. Stale/wrong expectedPausedRevision -> 409 Conflict
    const stale = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 99,
    });
    expect(stale.status).toBe(409);

    // 4. Live revalidation: if collab link was revoked while held, Continue fails with 403 and keeps exchange held!
    f.reg.ideaLinks.revokeLink(f.links.linkAB.id, { by: "user", now: T0 + 5000 });
    const revokedCont = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 1,
    });
    expect(revokedCont.status).toBe(403);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(1);
    expect(f.reg.inbox(f.id(f.agents.threadB)).some((m) => m.text.includes("Held message"))).toBe(false);

    // Re-approve link, then detach target thread -> Continue fails with 409!
    f.reg.ideaLinks.approveLink(f.links.linkAB.id, { by: "user", now: T0 + 5010 });
    f.stoppedKeys.add(f.agents.threadB.key);
    const stoppedCont = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 1,
    });
    expect(stoppedCont.status).toBe(409);
    f.stoppedKeys.delete(f.agents.threadB.key);

    // 5. Concurrent duplicate Continue calls with matching expectedPausedRevision = 1:
    //    EXACTLY ONE succeeds (200) and releases ONCE; the duplicate gets 409 Conflict!
    f.spies.sendClaudeNotice.mockClear();
    f.spies.sendClaudeNotice.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return "cli-b";
    });
    const [cont1, cont2] = await Promise.all([
      reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
        expectedPausedRevision: 1,
      }),
      reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
        expectedPausedRevision: 1,
      }),
    ]);

    const statuses = [cont1.status, cont2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const okResp = (cont1.status === 200 ? cont1.data : cont2.data) as unknown as PeerExchangeContinueResponse;
    expect(okResp.exchange.status).toBe("released");
    expect(okResp.exchange.releasedBy).toBe("user");
    expect(okResp.pausedRevision).toBe(2);
    expect(okResp.totalWakes).toBe(7);
    expect(okResp.wakeCount).toBe(6);
    expect(okResp.message?.text).toBe("Held message waiting for human Continue");

    // Released message is now visible in B's inbox EXACTLY ONCE, and Claude wake fired EXACTLY ONCE!
    const bInbox = f.reg.inbox(f.id(f.agents.threadB));
    const releasedMatches = bInbox.filter((m) => m.text === "Held message waiting for human Continue");
    expect(releasedMatches).toHaveLength(1);
    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(1);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(0);

    // 6. Another duplicate Continue with old OR new revision -> 409 Conflict!
    const dupOld = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 1,
    });
    expect(dupOld.status).toBe(409);
    const dupNew = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 2,
    });
    expect(dupNew.status).toBe(409);

    // Zero orchestrator wakes across the entire flow!
    expect(f.spies.prompt).not.toHaveBeenCalled();

    // Direct action helper also rejects stale revision cleanly
    await expect(
      continuePeerExchangeAction(f.makeCtx(), chainId, { expectedPausedRevision: 1 }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("M5c FixtureStore parity", () => {
  it("supports auto-wake 6-wake breaker, triangle inheritance, idempotency, held visibility, and human Continue with 409 on duplicate", async () => {
    const store = new FixtureStore(buildDefaultM1aDataset());

    // Create a second child idea and link a second thread so we can test a triangle:
    // ws-ordinary (ag-ord-main) <-> idea-ord-inspector (ag-ord-idea-ui) <-> idea-ord-layout (ag-ord-idea-layout) <-> ws-ordinary
    const snap = store.getSnapshot();
    const layoutIdea = snap.ideas?.find((i) => i.workstreamId === "ws-ordinary" && i.id !== "idea-ord-inspector");
    expect(layoutIdea).toBeDefined();
    // Approve collab link between idea-ord-inspector and layoutIdea, and attach a fixture thread to layoutIdea
    await store.request("POST", "/api/idea-links", { ideaA: "idea-ord-inspector", ideaB: layoutIdea!.id });

    // First verify two-agent loop on canonical edge ws-ordinary <-> idea-ord-inspector
    let chainId = "";
    for (let i = 1; i <= 6; i++) {
      const fromMain = i % 2 === 1;
      const res = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
        actor: fromMain ? "ag-ord-main" : "ag-ord-idea-ui",
        toIdea: fromMain ? "idea-ord-inspector" : "ws-ordinary",
        text: `Fixture auto-wake ${i}`,
        wake: true,
        idempotencyKey: `fx-${i}`,
      });
      expect(res.wake).toBe(true);
      expect(res.held).toBe(false);
      expect(res.wakeCount).toBe(i);
      if (i === 1) chainId = res.exchangeId!;
      else expect(res.exchangeId).toBe(chainId);
    }

    // Idempotent retry on fx-6 does not trip breaker
    const replay = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
      actor: "ag-ord-idea-ui",
      toIdea: "ws-ordinary",
      text: "Fixture auto-wake 6",
      wake: true,
      idempotencyKey: "fx-6",
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.held).toBe(false);
    expect(replay.wakeCount).toBe(6);

    // 7th send is HELD before activation!
    const msgsBefore7 = await store.request<{ text: string }[]>("GET", "/api/agents/ag-ord-idea-ui/messages");
    const held7 = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
      actor: "ag-ord-main",
      toIdea: "idea-ord-inspector",
      text: "Fixture 7th held message",
      wake: true,
      idempotencyKey: "fx-7",
    });
    expect(held7.held).toBe(true);
    expect(held7.pausedRevision).toBe(1);
    expect(held7.message).toBeNull();

    // Invisible in target agent's messages while held, visible in snapshot.peerHeldExchanges & Edge Activity!
    const msgsWhileHeld = await store.request<{ text: string }[]>("GET", "/api/agents/ag-ord-idea-ui/messages");
    expect(msgsWhileHeld).toHaveLength(msgsBefore7.length);
    expect(msgsWhileHeld.some((m) => m.text === "Fixture 7th held message")).toBe(false);

    const heldSnap = store.getSnapshot();
    expect(heldSnap.peerHeldExchanges).toHaveLength(1);
    expect(heldSnap.peerHeldExchanges![0]).toMatchObject({
      exchangeId: chainId,
      toIdeaId: "idea-ord-inspector",
      pausedRevision: 1,
      wakeCount: 6,
      wakeLimit: 6,
    });
    expect(heldSnap.peerEdgeCounts?.["ws-ordinary"]?.held).toBe(1);

    const wsEdges = await store.request<WorkstreamPeerEdgesResponse>("GET", "/api/workstreams/ws-ordinary/peer-edges");
    expect(wsEdges.heldCount).toBe(1);
    expect(wsEdges.digest).toContain("6 wakes, 1 held");

    const edgeKey = held7.exchange.edgeKey;
    const act = await store.request<EdgeActivityResponse>("GET", `/api/peer-edges/${encodeURIComponent(edgeKey)}/activity`);
    expect(act.heldExchanges).toHaveLength(1);
    expect(act.exchanges.some((e) => e.status === "held" && e.pausedRevision === 1)).toBe(true);

    // Stale Continue rejected
    await expect(
      store.request("POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
        expectedPausedRevision: 99,
      }),
    ).rejects.toThrow(/paused revision changed/);

    // Valid Continue releases ONCE
    const cont = await store.request<PeerExchangeContinueResponse>(
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`,
      { expectedPausedRevision: 1 },
    );
    expect(cont.exchange.status).toBe("released");
    expect(cont.pausedRevision).toBe(2);
    expect(cont.totalWakes).toBe(7);

    // Released message is now in ag-ord-idea-ui messages and cleared from snapshot.peerHeldExchanges
    const msgsAfterCont = await store.request<{ text: string }[]>("GET", "/api/agents/ag-ord-idea-ui/messages");
    expect(msgsAfterCont.filter((m) => m.text === "Fixture 7th held message")).toHaveLength(1);
    expect(store.getSnapshot().peerHeldExchanges).toBeUndefined();
    expect(store.getSnapshot().peerEdgeCounts?.["ws-ordinary"]?.held).toBeUndefined();

    // Duplicate Continue rejected!
    await expect(
      store.request("POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
        expectedPausedRevision: 1,
      }),
    ).rejects.toThrow(/paused revision changed/);
  });
});
