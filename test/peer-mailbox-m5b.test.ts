// M5b tests: passive peer mailbox (`wake: false`), live membership revalidation,
// hard passive transport guarantees, `noReply` terminal disposition & inbox pickup formatting,
// message-time endpoint/link snapshots, pull-only 1-line health digest, dedicated human
// Edge Activity cursor independent of agent `messages.read_at`, HTTP routes, legacy
// `POST /api/act/send` preservation, and FixtureStore parity.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction, sendMessage, type ActionContext } from "../server/actions.ts";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import { canonicalEdgeKey, formatInboxPickup } from "../server/peerMailbox.ts";
import { peerSendAction } from "../server/peerMailboxActions.ts";
import { handlePeerMailboxRoute, type PeerMailboxRouteContext } from "../server/peerMailboxRoutes.ts";
import { Registry, RegistryError, applyRegistry } from "../server/registry.ts";
import type {
  AgentView,
  EdgeActivityResponse,
  PeerEdgeMarkReadResponse,
  PeerSendResponse,
  WorkstreamPeerEdgesResponse,
  WorkstreamView,
} from "../shared/types.ts";
import { FixtureStore } from "../web/src/fixtureMode.ts";
import { buildDefaultM1aDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const TOKEN = "abcdef0123456789abcdef0123456789";

function buildFixture(dbFile = ":memory:") {
  const reg = new Registry(dbFile);

  // Workstream 1 agents
  const main1 = view({ key: "claude-app:main1", source: "claude-app", title: "Main Claude", app: { id: "main1", model: null } });
  const threadA = view({ key: "codex-app:threadA", source: "codex-app", title: "Idea A Codex", app: { id: "threadA", model: null } });
  const threadB = view({ key: "agy-app:threadB", source: "agy-app", title: "Idea B Agy", app: { id: "threadB", model: null } });
  const threadChild = view({ key: "claude-app:threadChild", source: "claude-app", title: "Child Claude", app: { id: "threadChild", model: null } });
  const threadPane = herdrView("w1:p5", "codex", "s-thread-pane");
  const threadDetached = view({ key: "codex-app:threadDetached", source: "codex-app", title: "Detached Codex", app: { id: "threadDetached", model: null } });
  const threadExtra = view({ key: "codex-app:threadExtra", source: "codex-app", title: "Extra Codex", app: { id: "threadExtra", model: null } });
  const orch1 = herdrView("w1:p1", "claude", "s-orch1");
  const workerOnly = herdrView("w1:p2", "codex", "s-worker-only");
  const advisor1 = herdrView("w1:p3", "claude", "s-advisor1");
  const subagentA = {
    ...view({ key: "claude-subagent:sub1", source: "claude-subagent", kind: "claude-subagent", title: "Subagent A" }),
    parentKey: threadA.key,
    parentSource: "claude-subagent" as const,
  };
  const unlinked = herdrView("w9:p9", "claude", "s-unlinked");

  // Workstream 2 agents
  const main2 = view({ key: "claude-app:main2", source: "claude-app", title: "WS2 Main", app: { id: "main2", model: null } });
  const threadWs2 = view({ key: "codex-app:threadWs2", source: "codex-app", title: "WS2 Thread", app: { id: "threadWs2", model: null } });
  const orch2 = herdrView("w2:p1", "claude", "s-orch2");

  const rawViews = [
    main1,
    threadA,
    threadB,
    threadChild,
    threadPane,
    threadDetached,
    threadExtra,
    orch1,
    workerOnly,
    advisor1,
    subagentA,
    unlinked,
    main2,
    threadWs2,
    orch2,
  ];
  const rows = reg.reconcile(rawViews, T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  // Workstreams
  const ws1 = reg.createWorkstream("research", id(main1), T0);
  const ws2 = reg.createWorkstream("other-project", id(main2), T0);
  reg.setOrchestrator(ws1.id, id(orch1));
  reg.setOrchestrator(ws2.id, id(orch2));
  reg.addThread(ws1.id, id(threadDetached), T0);
  reg.addThread(ws1.id, id(threadExtra), T0);

  // Advisory board seat
  const { board } = reg.boards.ensureBoard(ws1.id, { seedPresets: false, now: T0 });
  reg.boards.addSeat(board.id, { name: "skeptic", kind: "claude", paneId: "w1:p3", agentId: id(advisor1) }, T0);

  // Ideas in ws1
  const ideaA = reg.addIdea(ws1.id, "Idea A", "Desc A", "user", false, T0);
  const ideaB = reg.addIdea(ws1.id, "Idea B", "Desc B", "user", false, T0 + 1);
  const ideaChild = reg.addIdea(ideaA.id, "Child of A", "Desc Child", "user", false, T0 + 2);
  const ideaPane = reg.addIdea(ws1.id, "Pane Idea", "User-linked herdr pane", "user", false, T0 + 3);
  const ideaWorkerOnly = reg.addIdea(ws1.id, "Worker Only Idea", "No user thread", "user", false, T0 + 4);
  const ideaPendingNew = reg.addIdea(ws1.id, "Pending Idea", "Awaiting accept", id(orch1), true, T0 + 5);
  const ideaDoneParent = reg.addIdea(ws1.id, "Done Parent", "Done", "user", false, T0 + 6);
  reg.updateIdea(ideaDoneParent.id, { status: "done" }, T0 + 7);
  const ideaUnderDone = reg.addIdea(ideaDoneParent.id, "Under Done", "Open under done", "user", false, T0 + 8);

  // Ideas in ws2
  const ideaWs2 = reg.addIdea(ws2.id, "WS2 Idea", "Other workstream", "user", false, T0 + 9);

  // Bind user-linked threads and orchestrator-assigned worker
  reg.setAgentIdea(id(threadA), ideaA.id, "user", T0);
  reg.setAgentIdea(id(threadB), ideaB.id, "user", T0);
  reg.setAgentIdea(id(threadChild), ideaChild.id, "user", T0);
  reg.setAgentIdea(id(threadPane), ideaPane.id, "user", T0);
  reg.setAgentIdea(id(workerOnly), ideaWorkerOnly.id, id(orch1), T0, "impl");
  reg.setAgentIdea(id(threadWs2), ideaWs2.id, "user", T0);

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
      orchestratorId: w.orchestrator_id ?? null,
    }));

  const spies = {
    prompt: vi.fn(async () => undefined),
    queueCodexNotice: vi.fn(async () => undefined),
    sendClaudeNotice: vi.fn(async () => "cli-sid-1"),
    confirmClaudeNotice: vi.fn(async () => true),
    dispatchWorker: vi.fn(async () => {
      throw new Error("dispatchWorker must never be called by passive peer-send");
    }),
    refresh: vi.fn(async () => undefined),
  };

  let now = T0 + 1000;
  const makeCtx = (overrideNow?: number): ActionContext => {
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
      now: () => (overrideNow !== undefined ? overrideNow : ++now),
      workstreams: rebuildWorkstreams(),
      boardSeats: reg.boards.listAllSeatViews(agents),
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
    agents: {
      main1,
      threadA,
      threadB,
      threadChild,
      threadPane,
      threadDetached,
      threadExtra,
      orch1,
      workerOnly,
      advisor1,
      subagentA,
      unlinked,
      main2,
      threadWs2,
      orch2,
    },
    ideas: {
      ideaA,
      ideaB,
      ideaChild,
      ideaPane,
      ideaWorkerOnly,
      ideaPendingNew,
      ideaDoneParent,
      ideaUnderDone,
      ideaWs2,
    },
  };
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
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
    const given = method === "GET" ? tokenFromRequest(req.headers.authorization, url) : tokenFromRequest(req.headers.authorization, new URL("http://x/"));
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

describe("M5b additive schema, permissions, and atomic workstream cleanup", () => {
  it("creates additive peer_exchanges and peer_edge_cursors with 0600 permissions and cleans up atomically on deleteWorkstream", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m5b-db-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");
    const f = buildFixture(dbPath);

    // Check 0600 permissions on registry.db
    const mode = fs.statSync(dbPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Approve collab link in ws1 and send a passive peer exchange
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { by: "user", now: T0 + 10 });
    const res1 = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Hello from A to B",
    });
    f.reg.peerMailbox.markEdgeRead(res1.exchange.edgeKey, { now: T0 + 2000 });

    // Also record an exchange in ws2 (root <-> ideaWs2)
    const res2 = peerSendAction(f.makeCtx(), {
      actor: f.agents.main2.key,
      toIdea: f.ideas.ideaWs2.id,
      text: "WS2 root to child",
    });

    // Delete ws1 -> ws1 exchanges and cursors removed atomically, ws2 stays intact
    f.reg.deleteWorkstream(f.ws1.id);
    const db = f.reg.getDatabase();
    const ws1Ex = db.prepare("select count(*) as n from peer_exchanges where workstream_id = ?").get(f.ws1.id) as { n: number };
    const ws1Cur = db.prepare("select count(*) as n from peer_edge_cursors where workstream_id = ?").get(f.ws1.id) as { n: number };
    const ws2Ex = db.prepare("select count(*) as n from peer_exchanges where workstream_id = ?").get(f.ws2.id) as { n: number };
    expect(ws1Ex.n).toBe(0);
    expect(ws1Cur.n).toBe(0);
    expect(ws2Ex.n).toBe(1);
    expect(f.reg.peerMailbox.getExchange(res2.exchange.id)).toBeDefined();
    f.reg.close();
  });
});

describe("M5b live membership revalidation and strict passive wake:false enforcement", () => {
  it("rejects wake:true, detached, pending-new, proposed, revoked, worker-only, ambiguous, and cross-workstream targets", () => {
    const f = buildFixture();

    // 1. wake: true is strictly rejected in M5b
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaChild.id,
        text: "Wake attempt",
        wake: true,
      }),
    ).toThrow(/wake: true is not supported/);

    // 2. Non-linked siblings rejected; proposed collab link rejected; revoked collab link rejected
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaB.id,
        text: "No link yet",
      }),
    ).toThrow(/not linked/);

    const { link } = f.reg.ideaLinks.proposeLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { by: f.id(f.agents.orch1), now: T0 + 10 });
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaB.id,
        text: "Proposed link only",
      }),
    ).toThrow(/pending user approval/);

    f.reg.ideaLinks.approveLink(link.id, { by: "user", now: T0 + 11 });
    f.reg.ideaLinks.revokeLink(link.id, { by: "user", now: T0 + 12 });
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaB.id,
        text: "Revoked link",
      }),
    ).toThrow(/revoked/);

    // 3. Pending-new target idea rejected
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.main1.key,
        toIdea: f.ideas.ideaPendingNew.id,
        text: "Pending new target",
      }),
    ).toThrow(/waiting for the user's approval/);

    // 4. Cross-workstream target rejected
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaWs2.id,
        text: "Cross-ws attempt",
      }),
    ).toThrow(/cross-workstream/);

    // 5. Non-direct canonical grandchild rejected from Main (root) and filtered display fallback rejected
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.main1.key,
        toIdea: f.ideas.ideaChild.id,
        text: "Main to grandchild",
      }),
    ).toThrow(/direct canonical child/);
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.main1.key,
        toIdea: f.ideas.ideaUnderDone.id,
        text: "Main to child of done parent",
      }),
    ).toThrow(/direct canonical child/);

    // 6. Worker-only target rejected (never targets workers or calls dispatch)
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaWorkerOnly.id, { by: "user", now: T0 + 13 });
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaWorkerOnly.id,
        text: "To worker-only idea",
      }),
    ).toThrow(/only has assigned worker/);

    // 7. Non-thread senders rejected (worker, orchestrator, advisor, subagent, unlinked, detached)
    for (const [label, sender] of [
      ["worker", f.agents.workerOnly.key],
      ["orchestrator", f.agents.orch1.key],
      ["advisor", f.agents.advisor1.key],
      ["subagent", f.agents.subagentA.key],
      ["unlinked", f.agents.unlinked.key],
      ["detached", f.agents.threadDetached.key],
    ] as const) {
      expect(
        () =>
          peerSendAction(f.makeCtx(), {
            actor: sender,
            toIdea: f.ideas.ideaA.id,
            text: `From ${label}`,
          }),
        `expected ${label} sender to be rejected`,
      ).toThrow();
    }

    // 8. Detached target thread (unlinked in DB after snapshot built) rejected at delivery time
    const staleCtx = f.makeCtx();
    f.reg.setAgentIdea(f.id(f.agents.threadChild), null, "user", T0 + 20);
    expect(() =>
      peerSendAction(staleCtx, {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaChild.id,
        text: "Target just detached",
      }),
    ).toThrow(/no user-linked thread/);

    // 9. Ambiguous / multi-thread target rejected
    f.reg.setAgentIdea(f.id(f.agents.threadChild), f.ideas.ideaChild.id, "user", T0 + 21);
    // Simulate duplicate user-linked thread row in DB for ideaChild
    f.reg
      .getDatabase()
      .prepare("insert or replace into agent_ideas (agent_id, idea_id, by, at, label) values (?, ?, 'user', ?, null)")
      .run(f.id(f.agents.threadExtra), f.ideas.ideaChild.id, T0 + 22);
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaChild.id,
        text: "Ambiguous target",
      }),
    ).toThrow(/multiple user-linked threads/);

    // Clean up duplicate and test stopped target rejection
    f.reg.getDatabase().prepare("delete from agent_ideas where agent_id = ?").run(f.id(f.agents.threadExtra));
    f.stoppedKeys.add(f.agents.threadChild.key);
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaChild.id,
        text: "Stopped target",
      }),
    ).toThrow(/offline or stopped/);

    // Zero wakes, zero prompts, zero dispatches throughout every rejected call
    expect(f.spies.prompt).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.confirmClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.dispatchWorker).not.toHaveBeenCalled();
  });

  it("enforces hard passive transport: desktop inbox_queued with zero wake notices, pane-only rejects or stores pane_mailbox with zero herdr prompts", () => {
    const f = buildFixture();
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { by: "user", now: T0 + 10 });
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaPane.id, { by: "user", now: T0 + 11 });

    // 1. Desktop-app target (codex-app, claude-app, agy-app) -> inbox_queued, via='peer-mailbox', ZERO wake notices
    const toClaude = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "Passive update for Claude child",
      wake: false,
    });
    expect(toClaude.wake).toBe(false);
    expect(toClaude.exchange.deliveryMode).toBe("inbox_queued");
    expect(toClaude.exchange.relationship).toBe("child");
    expect(toClaude.exchange.wake).toBe(false);
    expect(toClaude.message).toMatchObject({
      via: "peer-mailbox",
      outcome: "queued",
      readAt: null,
      text: "Passive update for Claude child",
    });

    const toCodex = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadB.key,
      toIdea: f.ideas.ideaA.id,
      text: "Passive update for Codex peer",
    });
    expect(toCodex.exchange.deliveryMode).toBe("inbox_queued");
    expect(toCodex.exchange.relationship).toBe("collab");
    expect(toCodex.exchange.linkRevision).toBe(1);
    expect(toCodex.message?.via).toBe("peer-mailbox");

    // 2. Pane-only user-linked target thread: rejected by default (never prompts herdr!)
    expect(() =>
      peerSendAction(f.makeCtx(), {
        actor: f.agents.threadA.key,
        toIdea: f.ideas.ideaPane.id,
        text: "Should reject without allowPaneMailbox",
      }),
    ).toThrow(/herdr pane/);

    // 3. Pane-only with allowPaneMailbox: true -> stored in passive pane_mailbox, ZERO herdr prompts, zero messages row
    const toPane = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaPane.id,
      text: "Passive pane mailbox note",
      allowPaneMailbox: true,
    });
    expect(toPane.exchange.deliveryMode).toBe("pane_mailbox");
    expect(toPane.exchange.messageId).toBeNull();
    expect(toPane.message).toBeNull();
    expect(f.reg.inbox(f.id(f.agents.threadPane))).toHaveLength(0);

    // Hard guarantee: ZERO wake notices, ZERO herdr prompts, ZERO dispatch calls!
    expect(f.spies.prompt).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.confirmClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.dispatchWorker).not.toHaveBeenCalled();
  });
});

describe("M5b noReply terminal disposition & inbox pickup formatting", () => {
  it("persists noReply:true and formats inbox pickup as Peer FYI without inviting a reply, while keeping legacy inbox unchanged", () => {
    const f = buildFixture();
    const res = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "Heads up: schema migration merged.",
      noReply: true,
    });
    expect(res.exchange.noReply).toBe(true);

    const rows = f.reg.inbox(f.id(f.agents.threadChild));
    expect(rows).toHaveLength(1);
    const formatted = formatInboxPickup(rows, f.makeCtx().agents, f.reg.peerMailbox);
    expect(formatted.messages[0]).toMatchObject({
      via: "peer-mailbox",
      noReply: true,
      fromRef: null,
      fromIdeaId: f.ideas.ideaA.id,
      fromIdeaName: "Idea A",
      text: "Heads up: schema migration merged.",
    });
    expect(formatted.text).toContain("[Peer FYI · no reply requested]");
    expect(formatted.text).toContain("(no reply requested)");
    expect(formatted.text).not.toContain("send to the ref");
    expect(formatted.text).not.toContain(`(ref ${f.agents.threadA.key})`);

    // Replyable peer message (noReply: false) includes sender ref
    peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "Can you double-check edge case X?",
      noReply: false,
    });
    const mixedRows = f.reg.inbox(f.id(f.agents.threadChild));
    const mixedFormatted = formatInboxPickup(mixedRows, f.makeCtx().agents, f.reg.peerMailbox);
    expect(mixedFormatted.text).toContain("[Peer FYI · no reply requested]");
    expect(mixedFormatted.text).toContain("do not reply to Peer FYI items");
    expect(mixedFormatted.text).toContain(`[Peer message · idea "Idea A"]`);
    expect(mixedFormatted.text).toContain(`(ref ${f.agents.threadA.key})`);

    // Legacy non-peer inbox message keeps 100% identical original formatting
    f.reg.logMessage({
      from_agent_id: f.id(f.agents.orch1),
      to_agent_id: f.id(f.agents.main1),
      text: "Legacy orchestrator report",
      sent_at: T0 + 500,
      via: "am",
      outcome: "queued",
      error: null,
    });
    const legacyRows = f.reg.inbox(f.id(f.agents.main1));
    const legacyFormatted = formatInboxPickup(legacyRows, f.makeCtx().agents, f.reg.peerMailbox);
    expect(legacyFormatted.text).toMatch(/^\[Agent Manager\] 1 message \(reply: agent-manager skill, send to the ref\)\n- from /);
    expect(legacyFormatted.text).not.toContain("Peer FYI");
  });
});

describe("M5b message-time endpoint/link snapshots, pull-only health digest, and independent human cursor", () => {
  it("preserves message-time endpoint names and link revisions after link revocation and idea rename", () => {
    const f = buildFixture();
    const { link } = f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { by: "user", now: T0 + 10 });
    // Revoke and re-approve so revision becomes 3
    f.reg.ideaLinks.revokeLink(link.id, { by: "user", now: T0 + 11 });
    const rev3 = f.reg.ideaLinks.approveLink(link.id, { by: "user", now: T0 + 12 });
    expect(rev3.revision).toBe(3);

    const sent = peerSendAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Agreed on interface contract v1",
      noReply: true,
    });

    // Now revoke the link AND rename both ideas!
    f.reg.ideaLinks.revokeLink(link.id, { by: "user", now: T0 + 20 });
    f.reg.updateIdea(f.ideas.ideaA.id, { name: "Idea A Renamed" }, T0 + 21);
    f.reg.updateIdea(f.ideas.ideaB.id, { name: "Idea B Renamed" }, T0 + 22);

    const activity = f.reg.peerMailbox.listEdgeActivity(sent.exchange.edgeKey);
    expect(activity.currentLinkStatus).toBe("revoked");
    expect(activity.currentLinkRevision).toBe(4);
    expect(activity.endpoints.aCurrentName).toBe(
      f.ideas.ideaA.id < f.ideas.ideaB.id ? "Idea A Renamed" : "Idea B Renamed",
    );
    expect(activity.exchanges).toHaveLength(1);
    expect(activity.exchanges[0]).toMatchObject({
      fromIdeaName: "Idea A",
      toIdeaName: "Idea B",
      fromAgentId: f.id(f.agents.threadA),
      toAgentId: f.id(f.agents.threadB),
      linkId: link.id,
      linkRevision: 3,
      noReply: true,
    });
  });

  it("surfaces pull-only 1-line peerDigest in op:'health' with zero orchestrator wakes and no false thread-waiting alarms", () => {
    const f = buildFixture();
    const h0 = ideaAction(f.makeCtx(T0 + 2000), { actor: f.agents.orch1.key, op: "health" }) as {
      peerDigest: string;
      problems: { kind: string }[];
    };
    expect(h0.peerDigest).toBe("0 passive peer updates across 0 edges (0 wakes)");

    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { by: "user", now: T0 + 10 });
    peerSendAction(f.makeCtx(T0 + 2001), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "Update 1",
    });
    peerSendAction(f.makeCtx(T0 + 2002), {
      actor: f.agents.threadB.key,
      toIdea: f.ideas.ideaA.id,
      text: "Update 2",
      noReply: true,
    });

    const h1 = ideaAction(f.makeCtx(T0 + 2000 + 30 * 60_000), { actor: f.agents.orch1.key, op: "health" }) as {
      peerDigest: string;
      problems: { kind: string }[];
    };
    expect(h1.peerDigest).toBe("2 passive peer updates across 1 edge (0 wakes)");
    // Passive wake:false peer messages must NOT trigger false "the wake may have failed" thread-waiting alarms
    expect(h1.problems.some((p) => p.kind === "thread-waiting")).toBe(false);

    // Add a second edge (parent <-> child)
    peerSendAction(f.makeCtx(T0 + 2003), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "Update on second edge",
    });
    const h2 = ideaAction(f.makeCtx(T0 + 3000), { actor: f.agents.orch1.key, op: "health" }) as {
      peerDigest: string;
    };
    expect(h2.peerDigest).toBe("3 passive peer updates across 2 edges (0 wakes)");
    expect(f.spies.prompt).not.toHaveBeenCalled();
  });

  it("keeps dedicated Edge Activity human cursor completely independent of agent messages.read_at", () => {
    const f = buildFixture();
    const ex1 = peerSendAction(f.makeCtx(T0 + 100), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "First passive note",
    });
    const ex2 = peerSendAction(f.makeCtx(T0 + 200), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "Second passive note",
    });
    const edgeKey = ex1.exchange.edgeKey;

    // 1. Reading Edge Activity leaves unreadCount = 2 and messages.read_at = null
    const before = f.reg.peerMailbox.listEdgeActivity(edgeKey);
    expect(before.unreadCount).toBe(2);
    expect(before.cursor).toBeNull();
    expect(f.reg.inbox(f.id(f.agents.threadChild))).toHaveLength(2);

    // 2. Human marks read up to ex1 -> unreadCount becomes 1, agent inbox STILL has BOTH unread!
    const mark1 = f.reg.peerMailbox.markEdgeRead(edgeKey, { upToExchangeId: ex1.exchange.id, now: T0 + 250 });
    expect(mark1.unreadCount).toBe(1);
    expect(f.reg.inbox(f.id(f.agents.threadChild))).toHaveLength(2);

    // 3. Human marks all read -> unreadCount becomes 0, agent inbox STILL has BOTH unread!
    const mark2 = f.reg.peerMailbox.markEdgeRead(edgeKey, { now: T0 + 300 });
    expect(mark2.unreadCount).toBe(0);
    const inboxStillQueued = f.reg.inbox(f.id(f.agents.threadChild));
    expect(inboxStillQueued).toHaveLength(2);
    expect(inboxStillQueued.every((m) => m.read_at == null)).toBe(true);

    // 4. Reverse check: new message arrives, agent picks up inbox (sets messages.read_at),
    //    Edge Activity human unreadCount STILL reports 1 unread until human marks read!
    const ex3 = peerSendAction(f.makeCtx(T0 + 400), {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaChild.id,
      text: "Third passive note",
    });
    f.reg.markRead(
      f.reg.inbox(f.id(f.agents.threadChild)).map((m) => m.id),
      T0 + 410,
    );
    expect(f.reg.inbox(f.id(f.agents.threadChild))).toHaveLength(0);
    const afterAgentPickup = f.reg.peerMailbox.listEdgeActivity(edgeKey);
    expect(afterAgentPickup.unreadCount).toBe(1);
    expect(afterAgentPickup.exchanges.map((e) => e.id)).toContain(ex3.exchange.id);

    // 5. Monotonic guard: marking read at older ex1 never rewinds cursor past ex2
    const monotonic = f.reg.peerMailbox.markEdgeRead(edgeKey, { upToExchangeId: ex1.exchange.id, now: T0 + 420 });
    expect(monotonic.cursor.lastExchangeId).toBe(ex2.exchange.id);
    expect(monotonic.unreadCount).toBe(1);
  });
});

describe("M5b HTTP routes & legacy POST /api/act/send preservation", () => {
  it("serves POST /api/act/peer-send, GET /api/workstreams/:id/peer-edges, GET /api/peer-edges/:edgeKey/activity, and POST /api/peer-edges/:edgeKey/mark-read", async () => {
    const f = buildFixture();
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { by: "user", now: T0 + 10 });
    const base = await startPeerHttpServer(f.makeCtx, f.spies.refresh);

    // Unauthorized request rejected
    const unauth = await reqJson(base, "GET", `/api/workstreams/${f.ws1.id}/peer-edges`, undefined, false);
    expect(unauth.status).toBe(401);

    // wake: true rejected over HTTP with 400
    const badWake = await reqJson(base, "POST", "/api/act/peer-send", {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "No wakes allowed",
      wake: true,
    });
    expect(badWake.status).toBe(400);

    // Valid passive peer-send returns 202
    const sent = await reqJson(base, "POST", "/api/act/peer-send", {
      actor: f.agents.threadA.key,
      toIdea: f.ideas.ideaB.id,
      text: "HTTP passive FYI",
      noReply: true,
    });
    expect(sent.status).toBe(202);
    const payload = sent.data as unknown as PeerSendResponse;
    expect(payload.wake).toBe(false);
    expect(payload.exchange.noReply).toBe(true);
    expect(f.spies.refresh).toHaveBeenCalledTimes(1);

    // GET /api/workstreams/:id/peer-edges
    const edgesRes = await reqJson(base, "GET", `/api/workstreams/${f.ws1.id}/peer-edges`);
    expect(edgesRes.status).toBe(200);
    const wsEdges = edgesRes.data as unknown as WorkstreamPeerEdgesResponse;
    expect(wsEdges.totalExchanges).toBe(1);
    expect(wsEdges.totalUnread).toBe(1);
    expect(wsEdges.digest).toBe("1 passive peer update across 1 edge (0 wakes)");
    expect(wsEdges.edges).toHaveLength(1);

    // GET /api/peer-edges/:edgeKey/activity accepts reverse order b::a and normalizes to canonical edgeKey
    const reverseKey = `${f.ideas.ideaB.id}::${f.ideas.ideaA.id}`;
    const canonical = canonicalEdgeKey(f.ideas.ideaA.id, f.ideas.ideaB.id);
    const actRes = await reqJson(base, "GET", `/api/peer-edges/${encodeURIComponent(reverseKey)}/activity?workstreamId=${f.ws1.id}`);
    expect(actRes.status).toBe(200);
    const actData = actRes.data as unknown as EdgeActivityResponse;
    expect(actData.edgeKey).toBe(canonical);
    expect(actData.unreadCount).toBe(1);
    expect(actData.exchanges[0]?.text).toBe("HTTP passive FYI");

    // POST /api/peer-edges/:edgeKey/mark-read advances human cursor without touching agent messages.read_at
    const markRes = await reqJson(base, "POST", `/api/peer-edges/${encodeURIComponent(canonical)}/mark-read`, {});
    expect(markRes.status).toBe(200);
    const markData = markRes.data as unknown as PeerEdgeMarkReadResponse;
    expect(markData.unreadCount).toBe(0);
    expect(f.reg.inbox(f.id(f.agents.threadB))).toHaveLength(1);
  });

  it("leaves legacy sendMessage (POST /api/act/send) behavior and parameters 100% unchanged", async () => {
    const f = buildFixture();
    // Desktop Codex target still queues via='am' and calls queueCodexNotice
    const toApp = await sendMessage(f.makeCtx(), {
      from: f.agents.orch1.key,
      to: f.agents.threadA.key,
      text: "Legacy message to Codex app",
    });
    expect(toApp.via).toBe("am");
    expect(toApp.outcome).toBe("queued");
    expect(toApp.codexNotice).toBe("queued");
    expect(f.spies.queueCodexNotice).toHaveBeenCalledTimes(1);

    // Herdr pane target still calls ctx.prompt and logs submitted via='am'
    const toPane = await sendMessage(f.makeCtx(), {
      from: f.agents.main1.key,
      to: f.agents.orch1.key,
      text: "Legacy message to orchestrator pane",
    });
    expect(toPane.via).toBe("am");
    expect(toPane.outcome).toBe("submitted");
    expect(f.spies.prompt).toHaveBeenCalledWith("w1:p1", "Legacy message to orchestrator pane");
  });
});

describe("M5b FixtureStore parity", () => {
  it("supports peer-edges, edge activity, independent mark-read cursor, passive peer-send, and workstream delete cleanup", async () => {
    const store = new FixtureStore(buildDefaultM1aDataset());

    // Seeded exchanges present on ws-ordinary
    const snap0 = store.getSnapshot();
    expect(snap0.peerEdgeCounts?.["ws-ordinary"]).toEqual({ total: 2, unread: 2, edges: 1 });

    const wsEdges = await store.request<WorkstreamPeerEdgesResponse>("GET", "/api/workstreams/ws-ordinary/peer-edges");
    expect(wsEdges.totalExchanges).toBe(2);
    expect(wsEdges.totalUnread).toBe(2);
    expect(wsEdges.digest).toBe("2 passive peer updates across 1 edge (0 wakes)");
    const edgeKey = wsEdges.edges[0]!.edgeKey;

    const activity = await store.request<EdgeActivityResponse>("GET", `/api/peer-edges/${encodeURIComponent(edgeKey)}/activity`);
    expect(activity.exchanges).toHaveLength(2);
    expect(activity.exchanges[1]?.noReply).toBe(true);

    // Mark edge read -> human cursor updates while agent queued messages stay unread (readAt === null)
    const marked = await store.request<PeerEdgeMarkReadResponse>("POST", `/api/peer-edges/${encodeURIComponent(edgeKey)}/mark-read`, {});
    expect(marked.unreadCount).toBe(0);
    expect(store.getSnapshot().peerEdgeCounts?.["ws-ordinary"]?.unread).toBe(0);
    const agentMsgs = await store.request<{ readAt: number | null }[]>("GET", "/api/agents/ag-ord-idea-ui/messages");
    expect(agentMsgs.every((m) => m.readAt === null)).toBe(true);

    // wake: true rejected in FixtureStore too
    await expect(
      store.request("POST", "/api/act/peer-send", {
        actor: "ag-ord-main",
        toIdea: "idea-ord-inspector",
        text: "Should fail",
        wake: true,
      }),
    ).rejects.toThrow(/wake: true/);

    // Passive peer-send in FixtureStore works and preserves message-time idea name across rename
    const sent = await store.request<PeerSendResponse>("POST", "/api/act/peer-send", {
      actor: "ag-ord-main",
      toIdea: "idea-ord-inspector",
      text: "Passive fixture note",
      noReply: true,
    });
    expect(sent.wake).toBe(false);
    expect(sent.exchange.fromIdeaName).toBe("Atlas Shell Workspace");
    expect(sent.exchange.toIdeaName).toBe("Center-Width-Aware Inspector");
    expect(store.getSnapshot().peerEdgeCounts?.["ws-ordinary"]).toEqual({ total: 3, unread: 1, edges: 1 });

    await store.request("PATCH", "/api/ideas/idea-ord-inspector", { name: "Renamed Inspector" });
    const afterRename = await store.request<EdgeActivityResponse>("GET", `/api/peer-edges/${encodeURIComponent(edgeKey)}/activity`);
    expect(afterRename.endpoints.aCurrentName).toBe("Renamed Inspector");
    expect(afterRename.exchanges[2]?.toIdeaName).toBe("Center-Width-Aware Inspector");

    // Deleting workstream cleans up peer exchanges & counts
    await store.request("DELETE", "/api/workstreams/ws-ordinary");
    expect(store.getSnapshot().peerEdgeCounts?.["ws-ordinary"]).toBeUndefined();
  });
});
