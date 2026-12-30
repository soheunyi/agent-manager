// M5c Continue targeting regression tests:
// Reproduces the multi-destination held-chain scenario (6 wake reservations followed by held
// row for B, then held row for C on the same chain) across SQLite/HTTP routes, FixtureStore,
// and the client Continue transport used by Idea Map and Edge Activity.
//
// Verifies:
// - Ambiguous chain-only Continue (no held row ID when >= 2 held rows exist) is rejected (409)
//   without releasing any row, mutating pausedRevision/totalWakes, or firing any wake.
// - Row-bound Continue targeting C (`held.id` / `ex.id`) releases ONLY C's exact row, delivers
//   ONLY C's message, and fires ONLY C's wake while B stays held.
// - Stale revision clicks, concurrent double-clicks, and post-release retries on C are rejected
//   without releasing B or double-waking C.
// - Cross-chain, cross-workstream, revoked-link, and stopped-thread membership checks reject
//   cleanly without releasing anything.
// - Idea Map (`PeerHeldSummaryView`) and Edge Activity (`PeerExchangeView`) both bind Continue
//   to the displayed held row ID through `continueHeldPeerRow` / fixture transport.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ActionContext } from "../server/actions.ts";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import { peerSendWithWakeAction } from "../server/peerMailboxActions.ts";
import { handlePeerMailboxRoute, type PeerMailboxRouteContext } from "../server/peerMailboxRoutes.ts";
import { Registry, RegistryError, applyRegistry } from "../server/registry.ts";
import {
  PEER_WAKE_LIMIT,
  type AgentView,
  type EdgeActivityResponse,
  type PeerExchangeContinueResponse,
  type PeerSendResponse,
  type WorkstreamView,
} from "../shared/types.ts";
import { continueHeldPeerRow, continuePeerExchange } from "../web/src/api.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { buildDefaultM1aDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_810_000_000_000;
const TOKEN = "0123456789abcdef0123456789abcdef";

function buildTargetingFixture() {
  const reg = new Registry(":memory:");

  const main1 = view({ key: "claude-app:main1", source: "claude-app", title: "Main Claude", app: { id: "main1", model: null } });
  const threadA = view({ key: "agy-app:threadA", source: "agy-app", title: "Idea A Agy", app: { id: "threadA", model: null } });
  const threadB = view({ key: "claude-app:threadB", source: "claude-app", title: "Idea B Claude", app: { id: "threadB", model: null, cliSessionId: "cli-b" } });
  const threadC = view({ key: "codex-app:threadC", source: "codex-app", title: "Idea C Codex", app: { id: "threadC", model: null } });
  const threadD = view({ key: "codex-app:threadD", source: "codex-app", title: "Idea D Codex", app: { id: "threadD", model: null } });
  const threadE = view({ key: "claude-app:threadE", source: "claude-app", title: "Idea E Claude", app: { id: "threadE", model: null, cliSessionId: "cli-e" } });
  const orch1 = herdrView("w1:p1", "claude", "s-orch1");

  const main2 = view({ key: "claude-app:main2", source: "claude-app", title: "WS2 Main", app: { id: "main2", model: null } });
  const threadWs2 = view({ key: "codex-app:threadWs2", source: "codex-app", title: "WS2 Thread", app: { id: "threadWs2", model: null } });

  const rawViews = [main1, threadA, threadB, threadC, threadD, threadE, orch1, main2, threadWs2];
  const rows = reg.reconcile(rawViews, T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const ws1 = reg.createWorkstream("research", id(main1), T0);
  const ws2 = reg.createWorkstream("other-project", id(main2), T0);
  reg.setCoordinator(ws1.id, id(orch1));

  const ideaA = reg.addIdea(ws1.id, "Idea A", "Source idea", "user", false, T0 + 1);
  const ideaB = reg.addIdea(ws1.id, "Idea B", "Destination B", "user", false, T0 + 2);
  const ideaC = reg.addIdea(ws1.id, "Idea C", "Destination C", "user", false, T0 + 3);
  const ideaD = reg.addIdea(ws1.id, "Idea D", "Other chain source", "user", false, T0 + 4);
  const ideaE = reg.addIdea(ws1.id, "Idea E", "Other chain dest", "user", false, T0 + 5);
  const ideaWs2 = reg.addIdea(ws2.id, "WS2 Idea", "Other workstream idea", "user", false, T0 + 6);

  reg.setAgentIdea(id(threadA), ideaA.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadB), ideaB.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadC), ideaC.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadD), ideaD.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadE), ideaE.id, "user", T0 + 10);
  reg.setAgentIdea(id(threadWs2), ideaWs2.id, "user", T0 + 10);

  const linkAB = reg.ideaLinks.createApprovedLink(ideaA.id, ideaB.id, { by: "user", now: T0 + 20 }).link;
  const linkAC = reg.ideaLinks.createApprovedLink(ideaA.id, ideaC.id, { by: "user", now: T0 + 21 }).link;
  const linkBC = reg.ideaLinks.createApprovedLink(ideaB.id, ideaC.id, { by: "user", now: T0 + 22 }).link;
  const linkDE = reg.ideaLinks.createApprovedLink(ideaD.id, ideaE.id, { by: "user", now: T0 + 23 }).link;

  const stoppedKeys = new Set<string>();
  const rebuildAgents = (): AgentView[] => {
    const agentIdeas = reg.agentIdeas();
    const ideaLabels = reg.agentIdeaLabels();
    const queued = reg.inboxCounts();
    const base = applyRegistry(
      rawViews,
      new Map([...rows].map(([k, r]) => [k, reg.get(r.id)!])),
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

  const rebuildWorkstreams = (): WorkstreamView[] =>
    reg.listWorkstreams().map((w) => ({
      id: w.id,
      name: w.name,
      mainId: w.main_agent_id,
      threadIds: w.thread_ids,
      coordinatorId: w.coordinator_id ?? null,
    }));

  const spies = {
    prompt: vi.fn(async (_paneId: string, _text: string) => undefined),
    queueCodexNotice: vi.fn(async (_threadId: string, _messageId: number) => undefined),
    sendClaudeNotice: vi.fn(async (_hostId: string, _cliId: string | null, _messageId: number) => "cli-b"),
    confirmClaudeNotice: vi.fn(async (_cliSid: string, _messageId: number) => true),
    dispatchWorker: vi.fn(async () => {
      throw new Error("dispatchWorker must never be called");
    }),
    refresh: vi.fn(async () => undefined),
  };

  let now = T0 + 1000;
  const makeCtx = (): ActionContext => {
    const agents = rebuildAgents();
    return {
      registry: reg,
      agents,
      parentOf: new Map(),
      prompt: spies.prompt,
      queueCodexNotice: spies.queueCodexNotice,
      sendClaudeNotice: spies.sendClaudeNotice,
      confirmClaudeNotice: spies.confirmClaudeNotice,
      dispatchWorker: spies.dispatchWorker,
      now: () => ++now,
      workstreams: rebuildWorkstreams(),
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
    links: { linkAB, linkAC, linkBC, linkDE },
    agents: { main1, threadA, threadB, threadC, threadD, threadE, orch1, main2, threadWs2 },
    ideas: { ideaA, ideaB, ideaC, ideaD, ideaE, ideaWs2 },
  };
}

const servers: http.Server[] = [];
const openRegistries: Registry[] = [];

afterEach(async () => {
  setRuntimeFixtureForTest(null);
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  for (const reg of openRegistries.splice(0)) {
    try {
      reg.close();
    } catch {
      // ignore already closed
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

async function reqJson(base: string, method: string, reqPath: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${reqPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

/**
 * Helper: consume all 6 auto-wake slots on chain X, then create TWO held rows on chain X:
 * first held row destined for B (`claude-app`), second held row destined for C (`codex-app`).
 */
async function setupSixWakesThenHeldBAndC(f: ReturnType<typeof buildTargetingFixture>, base: string) {
  let chainId = "";
  for (let i = 1; i <= PEER_WAKE_LIMIT; i++) {
    const aToB = i % 2 === 1;
    const r = await reqJson(base, "POST", "/api/act/peer-send", {
      actor: aToB ? f.agents.threadA.key : f.agents.threadB.key,
      toIdea: aToB ? f.ideas.ideaB.id : f.ideas.ideaA.id,
      text: `Warmup wake ${i}`,
      wake: true,
      idempotencyKey: `warmup-${i}`,
    });
    expect(r.status).toBe(202);
    const payload = r.data as unknown as PeerSendResponse;
    expect(payload.held).toBe(false);
    expect(payload.wakeCount).toBe(i);
    if (i === 1) chainId = payload.exchangeId!;
    else expect(payload.exchangeId).toBe(chainId);
  }

  // 7th send -> held row for B (pausedRevision becomes 1)
  const heldBRes = await reqJson(base, "POST", "/api/act/peer-send", {
    actor: f.agents.threadA.key,
    toIdea: f.ideas.ideaB.id,
    text: "Held payload exclusively for B",
    wake: true,
    idempotencyKey: "held-for-b",
    exchangeId: chainId,
  });
  expect(heldBRes.status).toBe(202);
  const heldB = heldBRes.data as unknown as PeerSendResponse;
  expect(heldB.held).toBe(true);
  expect(heldB.pausedRevision).toBe(1);
  expect(heldB.exchange.toIdeaId).toBe(f.ideas.ideaB.id);

  // 8th send -> held row for C on the SAME chain (pausedRevision becomes 2)
  const heldCRes = await reqJson(base, "POST", "/api/act/peer-send", {
    actor: f.agents.threadA.key,
    toIdea: f.ideas.ideaC.id,
    text: "Held payload exclusively for C",
    wake: true,
    idempotencyKey: "held-for-c",
    exchangeId: chainId,
  });
  expect(heldCRes.status).toBe(202);
  const heldC = heldCRes.data as unknown as PeerSendResponse;
  expect(heldC.held).toBe(true);
  expect(heldC.pausedRevision).toBe(2);
  expect(heldC.exchange.toIdeaId).toBe(f.ideas.ideaC.id);

  f.spies.sendClaudeNotice.mockClear();
  f.spies.queueCodexNotice.mockClear();
  f.spies.prompt.mockClear();

  return { chainId, heldB, heldC };
}

/** Builds a FixtureStore with a second direct top-level idea + user-linked thread on `ws-ordinary` for two-destination testing. */
function buildTwoDestinationFixtureStore() {
  const dataset = buildDefaultM1aDataset();
  const wsOrd = dataset.snapshot.workstreams!.find((w) => w.id === "ws-ordinary")!;
  const ideaB = dataset.snapshot.ideas!.find((i) => i.id === "idea-ord-inspector")!;
  let ideaC = dataset.snapshot.ideas!.find(
    (i) => i.workstreamId === "ws-ordinary" && i.id !== ideaB.id && i.parentId === null && !i.pending,
  );
  if (!ideaC) {
    ideaC = {
      id: "idea-ord-dest-c",
      workstreamId: wsOrd.id,
      parentId: null,
      name: "Idea C Destination",
      description: "Second top-level idea for multi-destination held Continue targeting",
      status: "active",
      pending: null,
      latestFinding: null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    };
    dataset.snapshot.ideas!.push(ideaC);
  }

  const threadC: AgentView = {
    key: "codex-app:ag-ord-idea-c",
    id: "ag-ord-idea-c",
    source: "codex-app",
    kind: "codex",
    title: "Idea C Codex Thread",
    status: "idle",
    projects: ["/Users/demo/atlas"],
    lastActivityAt: dataset.snapshot.generatedAt - 5_000,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ideaId: ideaC.id,
    app: { id: "codex-ord-c", model: "gpt-5.4" },
  };
  dataset.snapshot.agents.push(threadC);
  wsOrd.threadIds = [...wsOrd.threadIds, threadC.id];

  const store = new FixtureStore(dataset);
  return { store, wsOrd, ideaB, ideaC, threadBId: "ag-ord-idea-ui", threadCId: threadC.id };
}

/** In FixtureStore: 6 wake reservations on chain X, then held row for B, then held row for C. */
async function setupFixtureSixWakesThenHeldBAndC(fx: ReturnType<typeof buildTwoDestinationFixtureStore>) {
  const { store, wsOrd, ideaB, ideaC, threadBId } = fx;
  let chainId = "";
  for (let i = 1; i <= PEER_WAKE_LIMIT; i++) {
    const fromMain = i % 2 === 1;
    const res = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
      actor: fromMain ? wsOrd.mainId! : threadBId,
      toIdea: fromMain ? ideaB.id : wsOrd.id,
      text: `Fixture warmup ${i}`,
      wake: true,
      idempotencyKey: `fx-warm-${i}`,
    });
    expect(res.held).toBe(false);
    expect(res.wakeCount).toBe(i);
    if (i === 1) chainId = res.exchangeId!;
    else expect(res.exchangeId).toBe(chainId);
  }

  // 7th send -> held for B (rev 1)
  const heldB = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
    actor: wsOrd.mainId!,
    toIdea: ideaB.id,
    text: "Fixture held message for B",
    wake: true,
    idempotencyKey: "fx-held-b",
    exchangeId: chainId,
  });
  expect(heldB.held).toBe(true);
  expect(heldB.pausedRevision).toBe(1);

  // 8th send -> held for C on same chain (rev 2)
  const heldC = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
    actor: wsOrd.mainId!,
    toIdea: ideaC.id,
    text: "Fixture held message for C",
    wake: true,
    idempotencyKey: "fx-held-c",
    exchangeId: chainId,
  });
  expect(heldC.held).toBe(true);
  expect(heldC.pausedRevision).toBe(2);

  return { chainId, heldB, heldC };
}

describe("M5c Continue targeting regression (SQLite store + HTTP route)", () => {
  it("rejects ambiguous chain-only Continue without releasing B or C, then releases ONLY C when targeted by held row ID while B stays held", async () => {
    const f = buildTargetingFixture();
    openRegistries.push(f.reg);
    const base = await startPeerHttpServer(() => f.makeCtx(), f.spies.refresh);

    const { chainId, heldB, heldC } = await setupSixWakesThenHeldBAndC(f, base);
    const bInboxBefore = f.reg.inbox(f.id(f.agents.threadB)).length;
    const cInboxBefore = f.reg.inbox(f.id(f.agents.threadC)).length;

    // Confirm both held rows are listed at live pausedRevision = 2
    const heldSummaries = f.reg.peerMailbox.listHeldExchanges(f.ws1.id);
    expect(heldSummaries).toHaveLength(2);
    expect(heldSummaries.map((h) => h.id)).toEqual([heldB.exchange.id, heldC.exchange.id]);
    expect(heldSummaries.every((h) => h.pausedRevision === 2)).toBe(true);

    // 1. Ambiguous chain-only Continue (current rev 2, no row ID) -> 409 Conflict, ZERO releases, ZERO wakes!
    const ambiguous = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 2,
    });
    expect(ambiguous.status).toBe(409);
    expect(String(ambiguous.data.error)).toMatch(/ambiguous continue/i);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(2);
    expect(f.reg.peerMailbox.getChain(chainId)?.paused_revision).toBe(2);
    expect(f.reg.peerMailbox.getChain(chainId)?.total_wakes).toBe(6);
    expect(f.reg.inbox(f.id(f.agents.threadB))).toHaveLength(bInboxBefore);
    expect(f.reg.inbox(f.id(f.agents.threadC))).toHaveLength(cInboxBefore);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();

    // 2. Ambiguous chain-only Continue with stale rev 1 -> 409 Conflict, ZERO releases!
    const ambiguousStale = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
      expectedPausedRevision: 1,
    });
    expect(ambiguousStale.status).toBe(409);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(2);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();

    // 3. Target C specifically by its held row ID (heldC.exchange.id) -> releases ONLY C!
    const contC = await reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`, {
      expectedPausedRevision: 2,
      exchangeId: chainId,
    });
    expect(contC.status).toBe(200);
    const contCData = contC.data as unknown as PeerExchangeContinueResponse;
    expect(contCData.exchange.id).toBe(heldC.exchange.id);
    expect(contCData.exchange.toIdeaId).toBe(f.ideas.ideaC.id);
    expect(contCData.exchange.status).toBe("released");
    expect(contCData.exchange.releasedBy).toBe("user");
    expect(contCData.message?.text).toBe("Held payload exclusively for C");
    expect(contCData.pausedRevision).toBe(3);
    expect(contCData.totalWakes).toBe(7);
    expect(contCData.wakeOutcome).toBe("codex_queued");

    // Exact message & wake assertions: C got its message & Codex wake ONCE; B got NOTHING!
    const cInboxAfterC = f.reg.inbox(f.id(f.agents.threadC));
    expect(cInboxAfterC).toHaveLength(cInboxBefore + 1);
    expect(cInboxAfterC.filter((m) => m.text === "Held payload exclusively for C")).toHaveLength(1);
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);
    expect(f.spies.queueCodexNotice).toHaveBeenCalledWith("threadC", contCData.message!.id);

    const bInboxAfterC = f.reg.inbox(f.id(f.agents.threadB));
    expect(bInboxAfterC).toHaveLength(bInboxBefore);
    expect(bInboxAfterC.some((m) => m.text.includes("Held payload exclusively for B"))).toBe(false);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.prompt).not.toHaveBeenCalled();

    // Unselected row B stays held with live pausedRevision = 3
    const remainingHeld = f.reg.peerMailbox.listHeldExchanges(f.ws1.id);
    expect(remainingHeld).toHaveLength(1);
    expect(remainingHeld[0]).toMatchObject({
      id: heldB.exchange.id,
      exchangeId: chainId,
      toIdeaId: f.ideas.ideaB.id,
      pausedRevision: 3,
    });

    // 4. Stale/double clicks on C (both old rev 2 AND new rev 3) -> 409, B stays held, C not double-woken!
    const doubleClickCOldRev = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`,
      { expectedPausedRevision: 2, exchangeId: chainId },
    );
    expect(doubleClickCOldRev.status).toBe(409);

    const doubleClickCNewRev = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`,
      { expectedPausedRevision: 3, exchangeId: chainId },
    );
    expect(doubleClickCNewRev.status).toBe(409);
    expect(String(doubleClickCNewRev.data.error)).toMatch(/already released/i);
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(1);

    // 5. Stale click on B using pre-C revision (2) -> 409, B stays held!
    const staleB = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(heldB.exchange.id)}/continue`,
      { expectedPausedRevision: 2, exchangeId: chainId },
    );
    expect(staleB.status).toBe(409);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(1);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();

    // 6. Concurrent double-click on B with fresh revision (3) -> exactly ONE 200 and ONE 409!
    f.spies.sendClaudeNotice.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return "cli-b";
    });
    const [bCont1, bCont2] = await Promise.all([
      reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(heldB.exchange.id)}/continue`, {
        expectedPausedRevision: 3,
        exchangeId: chainId,
      }),
      reqJson(base, "POST", `/api/peer-exchanges/${encodeURIComponent(heldB.exchange.id)}/continue`, {
        expectedPausedRevision: 3,
        exchangeId: chainId,
      }),
    ]);
    expect([bCont1.status, bCont2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const okB = (bCont1.status === 200 ? bCont1.data : bCont2.data) as unknown as PeerExchangeContinueResponse;
    expect(okB.exchange.id).toBe(heldB.exchange.id);
    expect(okB.message?.text).toBe("Held payload exclusively for B");
    expect(okB.pausedRevision).toBe(4);
    expect(okB.totalWakes).toBe(8);

    expect(f.reg.inbox(f.id(f.agents.threadB)).filter((m) => m.text === "Held payload exclusively for B")).toHaveLength(1);
    expect(f.spies.sendClaudeNotice).toHaveBeenCalledTimes(1);
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(0);
  });

  it("supports explicit peerExchangeId in body when path is chainId, and retains membership/link/chain checks", async () => {
    const f = buildTargetingFixture();
    openRegistries.push(f.reg);
    const base = await startPeerHttpServer(() => f.makeCtx(), f.spies.refresh);

    const { chainId, heldB, heldC } = await setupSixWakesThenHeldBAndC(f, base);

    // Create a second chain in ws1 (D -> E) and a chain in ws2 for cross-chain / cross-workstream checks
    const otherWs1 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.threadD.key,
      toIdea: f.ideas.ideaE.id,
      text: "Independent D -> E chain",
      wake: true,
      idempotencyKey: "other-de-1",
    });
    const otherWs2 = await peerSendWithWakeAction(f.makeCtx(), {
      actor: f.agents.main2.key,
      toIdea: f.ideas.ideaWs2.id,
      text: "WS2 chain",
      wake: true,
      idempotencyKey: "other-ws2-1",
    });
    f.spies.sendClaudeNotice.mockClear();
    f.spies.queueCodexNotice.mockClear();

    // Cross-chain mismatch: row C with wrong chainId in body -> 409, nothing released
    const wrongChainInBody = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`,
      { expectedPausedRevision: 2, exchangeId: otherWs1.exchangeId! },
    );
    expect(wrongChainInBody.status).toBe(409);

    // Cross-workstream mismatch: ws2 chain in path with ws1 row C in body -> 409, nothing released
    const wrongWsChain = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(otherWs2.exchangeId!)}/continue`,
      { expectedPausedRevision: 2, peerExchangeId: heldC.exchange.id },
    );
    expect(wrongWsChain.status).toBe(409);

    // Conflicting peerExchangeId in path and body -> 400, nothing released
    const conflictingRow = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`,
      { expectedPausedRevision: 2, peerExchangeId: heldB.exchange.id },
    );
    expect(conflictingRow.status).toBe(400);

    // Live link membership check on targeted row C: revoking A <-> C blocks Continue (403) without releasing B or C
    f.reg.ideaLinks.revokeLink(f.links.linkAC.id, { by: "user", now: T0 + 9000 });
    const revokedC = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`,
      { expectedPausedRevision: 2, peerExchangeId: heldC.exchange.id },
    );
    expect(revokedC.status).toBe(403);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(2);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();

    // Re-approve A <-> C, then stop C's thread -> 409 without releasing B or C
    f.reg.ideaLinks.approveLink(f.links.linkAC.id, { by: "user", now: T0 + 9010 });
    f.stoppedKeys.add(f.agents.threadC.key);
    const stoppedC = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`,
      { expectedPausedRevision: 2, peerExchangeId: heldC.exchange.id },
    );
    expect(stoppedC.status).toBe(409);
    f.stoppedKeys.delete(f.agents.threadC.key);
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id)).toHaveLength(2);

    // Chain path + explicit peerExchangeId for C succeeds and releases ONLY C while B stays held!
    const explicitBodyCont = await reqJson(
      base,
      "POST",
      `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`,
      { expectedPausedRevision: 2, peerExchangeId: heldC.exchange.id },
    );
    expect(explicitBodyCont.status).toBe(200);
    const data = explicitBodyCont.data as unknown as PeerExchangeContinueResponse;
    expect(data.exchange.id).toBe(heldC.exchange.id);
    expect(data.message?.text).toBe("Held payload exclusively for C");
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.reg.peerMailbox.listHeldExchanges(f.ws1.id).map((h) => h.id)).toEqual([heldB.exchange.id]);
  });
});

describe("M5c Continue targeting regression (FixtureStore, Idea Map & Edge Activity client transport)", () => {
  it("Idea Map transport (PeerHeldSummaryView) releases ONLY C when B and C are both held, rejects ambiguous chain-only Continue, and guards stale/double clicks", async () => {
    const fx = buildTwoDestinationFixtureStore();
    const { store, threadBId, threadCId } = fx;
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const { chainId, heldB, heldC } = await setupFixtureSixWakesThenHeldBAndC(fx);

    const bMsgsBefore = await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`);
    const cMsgsBefore = await store.request<{ text: string }[]>("GET", `/api/agents/${threadCId}/messages`);

    // 1. Ambiguous chain-only Continue in FixtureStore -> rejected without releasing B or C
    await expect(
      store.request("POST", `/api/peer-exchanges/${encodeURIComponent(chainId)}/continue`, {
        expectedPausedRevision: 2,
      }),
    ).rejects.toThrow(/ambiguous continue/i);
    expect(store.getSnapshot().peerHeldExchanges).toHaveLength(2);
    expect(await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`)).toHaveLength(bMsgsBefore.length);
    expect(await store.request<{ text: string }[]>("GET", `/api/agents/${threadCId}/messages`)).toHaveLength(cMsgsBefore.length);

    // 2. Idea Map displays snapshot.peerHeldExchanges; pick C's displayed PeerHeldSummaryView and invoke continueHeldPeerRow
    const displayedHeld = store.getSnapshot().peerHeldExchanges!;
    expect(displayedHeld).toHaveLength(2);
    const displayedC = displayedHeld.find((h) => h.id === heldC.exchange.id)!;
    const displayedB = displayedHeld.find((h) => h.id === heldB.exchange.id)!;
    expect(displayedC.toIdeaId).toBe(fx.ideaC.id);
    expect(displayedC.pausedRevision).toBe(2);

    const contC = await continueHeldPeerRow(displayedC);
    expect(contC.exchange.id).toBe(heldC.exchange.id);
    expect(contC.exchange.status).toBe("released");
    expect(contC.message?.text).toBe("Fixture held message for C");
    expect(contC.pausedRevision).toBe(3);

    // Verify captured write bound the request URL directly to heldC.id (NOT chainId)
    const lastWrite = store.capturedWrites[store.capturedWrites.length - 1]!;
    expect(lastWrite.path).toBe(`/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`);
    expect(lastWrite.body).toEqual({ expectedPausedRevision: 2, exchangeId: chainId });

    // Only C got its message; B received NOTHING and remains held at rev 3!
    const cMsgsAfter = await store.request<{ text: string }[]>("GET", `/api/agents/${threadCId}/messages`);
    const bMsgsAfter = await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`);
    expect(cMsgsAfter.filter((m) => m.text === "Fixture held message for C")).toHaveLength(1);
    expect(bMsgsAfter).toHaveLength(bMsgsBefore.length);
    expect(bMsgsAfter.some((m) => m.text === "Fixture held message for B")).toBe(false);

    const remaining = store.getSnapshot().peerHeldExchanges!;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      id: heldB.exchange.id,
      toIdeaId: fx.ideaB.id,
      pausedRevision: 3,
    });

    // 3. Stale & double-click checks in FixtureStore:
    //    - Repeating displayedC (stale rev 2) -> rejected
    await expect(continueHeldPeerRow(displayedC)).rejects.toThrow(/paused revision changed/i);
    //    - Repeating C's row ID with fresh rev 3 -> rejected (already released), B STILL held!
    await expect(continuePeerExchange(heldC.exchange.id, 3, chainId)).rejects.toThrow(/already released/i);
    //    - Clicking stale displayedB (rev 2 instead of current rev 3) -> rejected, B STILL held!
    await expect(continueHeldPeerRow(displayedB)).rejects.toThrow(/paused revision changed/i);
    expect(store.getSnapshot().peerHeldExchanges).toHaveLength(1);
    expect(await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`)).toHaveLength(bMsgsBefore.length);

    // 4. Refreshing displayedB (rev 3) releases B cleanly once
    const refreshedB = store.getSnapshot().peerHeldExchanges![0]!;
    expect(refreshedB.id).toBe(heldB.exchange.id);
    expect(refreshedB.pausedRevision).toBe(3);
    const contB = await continueHeldPeerRow(refreshedB);
    expect(contB.exchange.id).toBe(heldB.exchange.id);
    expect(contB.message?.text).toBe("Fixture held message for B");
    expect(contB.pausedRevision).toBe(4);
    expect(store.getSnapshot().peerHeldExchanges).toBeUndefined();
    const bMsgsFinal = await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`);
    expect(bMsgsFinal.filter((m) => m.text === "Fixture held message for B")).toHaveLength(1);
  });

  it("Edge Activity transport (PeerExchangeView) releases ONLY C from edge C's activity drawer while keeping B held", async () => {
    const fx = buildTwoDestinationFixtureStore();
    const { store, threadBId, threadCId } = fx;
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const { chainId, heldB, heldC } = await setupFixtureSixWakesThenHeldBAndC(fx);

    const bMsgsBefore = await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`);
    const cMsgsBefore = await store.request<{ text: string }[]>("GET", `/api/agents/${threadCId}/messages`);

    // Load Edge Activity for edge A <-> C, grab the displayed held PeerExchangeView, and click Continue
    const edgeCActivity = await store.request<EdgeActivityResponse>(
      "GET",
      `/api/peer-edges/${encodeURIComponent(heldC.exchange.edgeKey)}/activity?workstreamId=${encodeURIComponent(fx.wsOrd.id)}`,
    );
    const displayedRowC = edgeCActivity.exchanges.find((e) => e.id === heldC.exchange.id)!;
    expect(displayedRowC.status).toBe("held");
    expect(displayedRowC.pausedRevision).toBe(2);

    const contC = await continueHeldPeerRow(displayedRowC);
    expect(contC.exchange.id).toBe(heldC.exchange.id);
    expect(contC.exchange.toIdeaId).toBe(fx.ideaC.id);
    expect(contC.message?.text).toBe("Fixture held message for C");

    const lastWrite = store.capturedWrites[store.capturedWrites.length - 1]!;
    expect(lastWrite.path).toBe(`/api/peer-exchanges/${encodeURIComponent(heldC.exchange.id)}/continue`);
    expect(lastWrite.body).toEqual({ expectedPausedRevision: 2, exchangeId: chainId });

    // Edge C activity now shows C released; edge B activity still shows B held at rev 3!
    const edgeCAfter = await store.request<EdgeActivityResponse>(
      "GET",
      `/api/peer-edges/${encodeURIComponent(heldC.exchange.edgeKey)}/activity?workstreamId=${encodeURIComponent(fx.wsOrd.id)}`,
    );
    expect(edgeCAfter.heldExchanges).toBeUndefined();
    expect(edgeCAfter.exchanges.find((e) => e.id === heldC.exchange.id)?.status).toBe("released");

    const edgeBAfter = await store.request<EdgeActivityResponse>(
      "GET",
      `/api/peer-edges/${encodeURIComponent(heldB.exchange.edgeKey)}/activity?workstreamId=${encodeURIComponent(fx.wsOrd.id)}`,
    );
    expect(edgeBAfter.heldExchanges).toHaveLength(1);
    expect(edgeBAfter.heldExchanges![0]!.id).toBe(heldB.exchange.id);
    expect(edgeBAfter.heldExchanges![0]!.pausedRevision).toBe(3);

    expect(await store.request<{ text: string }[]>("GET", `/api/agents/${threadCId}/messages`)).toHaveLength(cMsgsBefore.length + 1);
    expect(await store.request<{ text: string }[]>("GET", `/api/agents/${threadBId}/messages`)).toHaveLength(bMsgsBefore.length);
  });

  it("both the project page and EdgeActivity.tsx bind Continue through continueHeldPeerRow(held/ex) and never send chain exchangeId as the route target", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const pageSrc = fs.readFileSync(path.join(root, "web/src/overview/WorkstreamPage.tsx"), "utf8");
    const dockSrc = fs.readFileSync(path.join(root, "web/src/overview/NeedDock.tsx"), "utf8");
    const edgeActivitySrc = fs.readFileSync(path.join(root, "web/src/EdgeActivity.tsx"), "utf8");

    expect(pageSrc).toContain("continueHeldPeerRow(held)");
    expect(pageSrc).not.toContain("continuePeerExchange(");
    // The row passes its own exchange, and cannot be pressed again while it is sent.
    expect(dockSrc).toContain("<PushButton disabled={busy} onClick={() => run(act.proceed(need))}>Continue</PushButton>");

    expect(edgeActivitySrc).toContain("continueHeldPeerRow(ex)");
    expect(edgeActivitySrc).not.toContain("continuePeerExchange(ex.exchangeId");
    expect(edgeActivitySrc).toContain("setContinuingId(ex.id)");
  });
});
