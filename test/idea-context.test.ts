// M5a tests: bounded, 0-wake, read-only GET /api/act/idea-context and POST /api/act/idea-links.
// Verifies canonical parent-child eligibility (never filtered display fallbacks), approved same-workstream
// collab links, cross-workstream denial, invalid/revoked/pending link denial, actor access rules,
// strict response bounds, and zero side effects (no DB writes, no wakes, no inbox read_at changes).

import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionContext } from "../server/actions.ts";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import { IDEA_CONTEXT_BOUNDS, proposeIdeaLinkAction, readIdeaContext } from "../server/ideaLinkActions.ts";
import { handleIdeaLinkRoute, type IdeaLinkRouteContext } from "../server/ideaLinkRoutes.ts";
import { Registry, RegistryError, applyRegistry } from "../server/registry.ts";
import type { AgentView, IdeaContextResponse, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const TOKEN = "abcdef0123456789abcdef0123456789";

function buildFixture() {
  const reg = new Registry(":memory:");

  // Workstream 1 agents
  const main1 = view({ key: "claude-app:main1", source: "claude-app", app: { id: "main1", model: null } });
  const threadA = view({ key: "codex-app:threadA", source: "codex-app", app: { id: "threadA", model: null } });
  const threadB = view({ key: "agy-app:threadB", source: "agy-app", app: { id: "threadB", model: null } });
  const threadChild = view({ key: "codex-app:threadChild", source: "codex-app", app: { id: "threadChild", model: null } });
  const threadDetached = view({ key: "codex-app:threadDetached", source: "codex-app", app: { id: "threadDetached", model: null } });
  const orch1 = herdrView("w1:p1", "claude", "s-orch1");
  const workerA = herdrView("w1:p2", "codex", "s-workerA");
  const advisor1 = herdrView("w1:p3", "claude", "s-advisor1");
  const subagentA = {
    ...view({ key: "claude-subagent:sub1", source: "claude-subagent", kind: "claude-subagent" }),
    parentKey: threadA.key,
    parentSource: "claude-subagent" as const,
  };
  const unlinked = herdrView("w9:p9", "claude", "s-unlinked");

  // Workstream 2 agents
  const main2 = view({ key: "claude-app:main2", source: "claude-app", app: { id: "main2", model: null } });
  const threadWs2 = view({ key: "codex-app:threadWs2", source: "codex-app", app: { id: "threadWs2", model: null } });
  const orch2 = herdrView("w2:p1", "claude", "s-orch2");

  const rawViews = [
    main1,
    threadA,
    threadB,
    threadChild,
    threadDetached,
    orch1,
    workerA,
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

  // Advisory board seat for advisor1
  const { board } = reg.boards.ensureBoard(ws1.id, { seedPresets: false, now: T0 });
  reg.boards.addSeat(board.id, { name: "skeptic", kind: "claude", paneId: "w1:p3", agentId: id(advisor1) }, T0);

  // Ideas in ws1:
  // root (ws1.id)
  //  ├── ideaA (top-level)
  //  │    └── ideaChild (child of A)
  //  ├── ideaB (top-level sibling of A)
  //  ├── ideaDoneParent (done)
  //  │    └── ideaUnderDone (open child of done parent)
  //  └── ideaPendingNew (pending: "new")
  const ideaA = reg.addIdea(ws1.id, "Idea A", "Description for A", "user", false, T0, {
    rationale: "Why A exists",
    plan: "Plan for A: step 1, step 2",
  });
  const ideaB = reg.addIdea(ws1.id, "Idea B", "Description for B", "user", false, T0 + 1, {
    rationale: "Why B exists",
    plan: "Plan for B: benchmark latency",
  });
  const ideaChild = reg.addIdea(ideaA.id, "Child of A", "Description for Child", "user", false, T0 + 2, {
    rationale: "Child rationale",
    plan: "Child plan",
  });
  const ideaDoneParent = reg.addIdea(ws1.id, "Done Parent", "Finished parent", "user", false, T0 + 3);
  reg.updateIdea(ideaDoneParent.id, { status: "done" }, T0 + 4);
  const ideaUnderDone = reg.addIdea(ideaDoneParent.id, "Child of Done Parent", "Still open", "user", false, T0 + 5);
  const ideaPendingNew = reg.addIdea(ws1.id, "Proposed Idea", "Not yet approved", id(orch1), true, T0 + 6, {
    rationale: "Needs user accept",
    plan: "Draft plan",
  });

  // Ideas in ws2
  const ideaWs2 = reg.addIdea(ws2.id, "WS2 Idea", "Secret WS2 desc", "user", false, T0 + 7, {
    plan: "Secret WS2 plan",
  });

  // Bind threads and workers to ideas
  reg.setAgentIdea(id(threadA), ideaA.id, "user", T0);
  reg.setAgentIdea(id(threadB), ideaB.id, "user", T0);
  reg.setAgentIdea(id(threadChild), ideaChild.id, "user", T0);
  reg.setAgentIdea(id(workerA), ideaA.id, id(orch1), T0, "impl");
  reg.setAgentIdea(id(threadWs2), ideaWs2.id, "user", T0);

  // Findings
  reg.addFinding(ws1.id, "Root finding 1", id(orch1), T0 + 10);
  reg.addFinding(ideaA.id, "A finding 1", id(orch1), T0 + 11);
  reg.addFinding(ideaB.id, "B finding 1", id(orch1), T0 + 12);
  reg.addFinding(ideaChild.id, "Child finding 1", id(orch1), T0 + 13);
  reg.addFinding(ideaWs2.id, "WS2 secret finding", id(orch2), T0 + 14);

  const rebuildAgents = (): AgentView[] => {
    const agentIdeas = reg.agentIdeas();
    const ideaLabels = reg.agentIdeaLabels();
    const base = applyRegistry(
      rawViews,
      new Map([...rows].map(([k, r]) => [k, reg.get(r.id)!])),
    );
    return base.map((a) => ({
      ...a,
      ...(agentIdeas.has(a.id) ? { ideaId: agentIdeas.get(a.id) } : {}),
      ...(ideaLabels.has(a.id) ? { ideaLabel: ideaLabels.get(a.id) } : {}),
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
    sendClaudeNotice: vi.fn(async () => undefined),
    confirmClaudeNotice: vi.fn(async () => false),
    dispatchWorker: vi.fn(async () => {
      throw new Error("dispatch must never be called during read");
    }),
    refresh: vi.fn(async () => undefined),
  };

  let now = T0 + 100;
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
      boardSeats: reg.boards.listAllSeatViews(agents),
    };
  };

  return {
    reg,
    ws1,
    ws2,
    id,
    spies,
    makeCtx,
    agents: {
      main1,
      threadA,
      threadB,
      threadChild,
      threadDetached,
      orch1,
      workerA,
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
      ideaDoneParent,
      ideaUnderDone,
      ideaPendingNew,
      ideaWs2,
    },
  };
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function startHttpServer(makeCtx: () => ActionContext, refresh: () => Promise<void>) {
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
  const routeCtx: IdeaLinkRouteContext = { actionContext: makeCtx, refresh, sendJson, readJson };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const given = method === "GET" ? tokenFromRequest(req.headers.authorization, url) : tokenFromRequest(req.headers.authorization, new URL("http://x/"));
    if (!tokenMatches(TOKEN, given)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const handled = await handleIdeaLinkRoute(routeCtx, req, res, url, method);
    if (!handled) sendJson(res, 404, { error: "not found" });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

async function reqJson(base: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

describe("GET /api/act/idea-context eligibility & access rules", () => {
  it("allows canonical parent-child relationships in both directions and root<->top-level child, never display fallbacks", () => {
    const f = buildFixture();
    const ctx = f.makeCtx();

    // Parent A reads direct child ideaChild
    const aToChild = readIdeaContext(ctx, { actor: f.agents.threadA.key, idea: f.ideas.ideaChild.id });
    expect(aToChild.relationship).toBe("child");
    expect(aToChild.link).toBeNull();
    expect(aToChild.target).toMatchObject({
      id: f.ideas.ideaChild.id,
      name: "Child of A",
      plan: "Child plan",
      findings: [expect.objectContaining({ text: "Child finding 1" })],
    });

    // Child reads canonical parent A
    const childToA = readIdeaContext(ctx, { actor: f.agents.threadChild.key, idea: f.ideas.ideaA.id });
    expect(childToA.relationship).toBe("parent");
    expect(childToA.target.plan).toBe("Plan for A: step 1, step 2");

    // Top-level A reads workstream root (canonical parent)
    const aToRoot = readIdeaContext(ctx, { actor: f.agents.threadA.key, idea: f.ws1.id });
    expect(aToRoot.relationship).toBe("parent");
    expect(aToRoot.target.isRoot).toBe(true);
    expect(aToRoot.target.findings[0]?.text).toBe("Root finding 1");

    // Main (workstream root) reads direct top-level child A, and self (root)
    const mainToA = readIdeaContext(ctx, { actor: f.agents.main1.key, idea: f.ideas.ideaA.id });
    expect(mainToA.relationship).toBe("child");
    const mainToRoot = readIdeaContext(ctx, { actor: f.agents.main1.key, idea: f.ws1.id });
    expect(mainToRoot.relationship).toBe("self");

    // Main is DENIED on deeper grandchild (parent_id !== null)
    expect(() => readIdeaContext(ctx, { actor: f.agents.main1.key, idea: f.ideas.ideaChild.id })).toThrow(/direct canonical child/);

    // Stored canonical parent check (never display fallback):
    // Bind a thread to `ideaUnderDone` (whose stored parent is `ideaDoneParent`, status="done").
    const threadUnderDone = view({ key: "codex-app:underDone", source: "codex-app", app: { id: "underDone", model: null } });
    const row = f.reg.reconcile([threadUnderDone], T0 + 20, true).get(threadUnderDone.key)!;
    f.reg.setAgentIdea(row.id, f.ideas.ideaUnderDone.id, "user", T0 + 20);
    const ctx2: ActionContext = {
      ...f.makeCtx(),
      agents: [...f.makeCtx().agents, { ...threadUnderDone, id: row.id, ideaId: f.ideas.ideaUnderDone.id }],
      workstreams: f.reg.listWorkstreams().map((w) => ({
        id: w.id,
        name: w.name,
        mainId: w.main_agent_id,
        threadIds: w.thread_ids,
        orchestratorId: w.orchestrator_id ?? null,
      })),
    };
    // Can read its stored done parent:
    const toDoneParent = readIdeaContext(ctx2, { actor: threadUnderDone.key, idea: f.ideas.ideaDoneParent.id });
    expect(toDoneParent.relationship).toBe("parent");
    // CANNOT read the workstream root even though a UI filter hiding done ideas would visually hang it under root!
    expect(() => readIdeaContext(ctx2, { actor: threadUnderDone.key, idea: f.ws1.id })).toThrow(/not the canonical parent/);
  });

  it("denies unlinked, proposed (pending), and revoked collab links, and allows approved links bidirectionally", () => {
    const f = buildFixture();

    // Unlinked siblings A and B -> denied
    expect(() => readIdeaContext(f.makeCtx(), { actor: f.agents.threadA.key, idea: f.ideas.ideaB.id })).toThrow(/not linked/);
    expect(() => readIdeaContext(f.makeCtx(), { actor: f.agents.threadB.key, idea: f.ideas.ideaA.id })).toThrow(/not linked/);

    // Agent proposes A <-> B -> still pending -> denied in both directions
    const proposed = proposeIdeaLinkAction(f.makeCtx(), {
      actor: f.agents.threadA.key,
      ideaA: f.ideas.ideaA.id,
      ideaB: f.ideas.ideaB.id,
      why: "compare findings",
    });
    expect(proposed.link.status).toBe("proposed");
    expect(() => readIdeaContext(f.makeCtx(), { actor: f.agents.threadA.key, idea: f.ideas.ideaB.id })).toThrow(/pending user approval/);
    expect(() => readIdeaContext(f.makeCtx(), { actor: f.agents.threadB.key, idea: f.ideas.ideaA.id })).toThrow(/pending user approval/);

    // User approves -> allowed in BOTH directions (undirected!)
    const approved = f.reg.ideaLinks.approveLink(proposed.link.id, { now: T0 + 200 });
    const aToB = readIdeaContext(f.makeCtx(), { actor: f.agents.threadA.key, idea: f.ideas.ideaB.id });
    expect(aToB.relationship).toBe("collab");
    expect(aToB.link).toEqual({ id: approved.id, revision: approved.revision, rationale: "compare findings" });
    expect(aToB.target.plan).toBe("Plan for B: benchmark latency");

    const bToA = readIdeaContext(f.makeCtx(), { actor: f.agents.threadB.key, idea: f.ideas.ideaA.id });
    expect(bToA.relationship).toBe("collab");
    expect(bToA.link?.id).toBe(approved.id);
    expect(bToA.target.plan).toBe("Plan for A: step 1, step 2");

    // User revokes -> immediately denied in BOTH directions
    f.reg.ideaLinks.revokeLink(approved.id, { now: T0 + 210 });
    expect(() => readIdeaContext(f.makeCtx(), { actor: f.agents.threadA.key, idea: f.ideas.ideaB.id })).toThrow(/revoked/);
    expect(() => readIdeaContext(f.makeCtx(), { actor: f.agents.threadB.key, idea: f.ideas.ideaA.id })).toThrow(/revoked/);
  });

  it("denies cross-workstream access, pending-new targets, and unauthorized actor places", () => {
    const f = buildFixture();
    const ctx = f.makeCtx();

    // Cross-workstream denials for every actor place
    expect(() => readIdeaContext(ctx, { actor: f.agents.threadA.key, idea: f.ideas.ideaWs2.id })).toThrow(/cross-workstream/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.main1.key, idea: f.ideas.ideaWs2.id })).toThrow(/cross-workstream/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.main1.key, idea: f.ws2.id })).toThrow(/cross-workstream/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.workerA.key, idea: f.ideas.ideaWs2.id })).toThrow(/cross-workstream/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.orch1.key, idea: f.ideas.ideaWs2.id })).toThrow(/cross-workstream/);

    // Same-workstream orchestrator allowed on approved idea, denied on pending-new idea
    const orchRead = readIdeaContext(ctx, { actor: f.agents.orch1.key, idea: f.ideas.ideaB.id });
    expect(orchRead.relationship).toBe("orchestrator");
    expect(() => readIdeaContext(ctx, { actor: f.agents.orch1.key, idea: f.ideas.ideaPendingNew.id })).toThrow(/waiting for the user's approval/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.main1.key, idea: f.ideas.ideaPendingNew.id })).toThrow(/waiting for the user's approval/);

    // Actor access rules: unlinked, advisor, subagent, detached thread denied
    expect(() => readIdeaContext(ctx, { actor: f.agents.unlinked.key, idea: f.ideas.ideaA.id })).toThrow(/not in a workstream/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.advisor1.key, idea: f.ideas.ideaA.id })).toThrow(/advisory board/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.subagentA.key, idea: f.ideas.ideaA.id })).toThrow(/subagents/);
    expect(() => readIdeaContext(ctx, { actor: f.agents.threadDetached.key, idea: f.ideas.ideaA.id })).toThrow(/not linked to an idea/);

    // Worker assigned to idea A: allowed on A's canonical child, denied on unlinked B, allowed once A<->B approved
    expect(readIdeaContext(ctx, { actor: f.agents.workerA.key, idea: f.ideas.ideaChild.id }).relationship).toBe("child");
    expect(() => readIdeaContext(ctx, { actor: f.agents.workerA.key, idea: f.ideas.ideaB.id })).toThrow(/not linked/);
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { now: T0 + 300 });
    expect(readIdeaContext(f.makeCtx(), { actor: f.agents.workerA.key, idea: f.ideas.ideaB.id }).relationship).toBe("collab");

    // Link proposal rules: worker, advisor, unlinked, cross-ws, and non-endpoint idea thread are denied
    expect(() =>
      proposeIdeaLinkAction(f.makeCtx(), { actor: f.agents.workerA.key, ideaA: f.ideas.ideaB.id, ideaB: f.ideas.ideaChild.id }),
    ).toThrow(/only a workstream's orchestrator or a linked idea thread/);
    expect(() =>
      proposeIdeaLinkAction(f.makeCtx(), { actor: f.agents.advisor1.key, ideaA: f.ideas.ideaB.id, ideaB: f.ideas.ideaChild.id }),
    ).toThrow(/advisory board/);
    expect(() =>
      proposeIdeaLinkAction(f.makeCtx(), { actor: f.agents.threadA.key, ideaA: f.ideas.ideaB.id, ideaB: f.ideas.ideaChild.id }),
    ).toThrow(/involving its own idea/);
    expect(() =>
      proposeIdeaLinkAction(f.makeCtx(), { actor: f.agents.orch1.key, ideaA: f.ideas.ideaA.id, ideaB: f.ideas.ideaWs2.id }),
    ).toThrow(/own workstream/);
  });

  it("enforces strict bounds and truncation flags even when callers ask for unbounded values", () => {
    const f = buildFixture();
    const bigDesc = "D".repeat(3500);
    const bigWhy = "W".repeat(1800);
    const bigPlan = "P".repeat(15000);
    const bigIdea = f.reg.addIdea(f.ws1.id, "Big Idea", bigDesc, "user", false, T0 + 20, {
      rationale: bigWhy,
      plan: bigPlan,
    });
    for (let i = 0; i < 15; i++) {
      f.reg.addFinding(bigIdea.id, `Finding #${i}: ${"x".repeat(450)}`, f.id(f.agents.orch1), T0 + 30 + i);
    }
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, bigIdea.id, { now: T0 + 50 });

    // Default bounds
    const def = readIdeaContext(f.makeCtx(), { actor: f.agents.threadA.key, idea: bigIdea.id });
    expect(def.target.description).toHaveLength(IDEA_CONTEXT_BOUNDS.defaultMaxDescriptionChars);
    expect(def.target.descriptionTruncated).toBe(true);
    expect(def.target.rationale).toHaveLength(IDEA_CONTEXT_BOUNDS.defaultMaxRationaleChars);
    expect(def.target.rationaleTruncated).toBe(true);
    expect(def.target.plan).toHaveLength(IDEA_CONTEXT_BOUNDS.defaultMaxPlanChars);
    expect(def.target.planTruncated).toBe(true);
    expect(def.target.findings).toHaveLength(IDEA_CONTEXT_BOUNDS.defaultFindingsLimit);
    expect(def.target.findingsTotal).toBe(15);
    expect(def.target.findingsTruncated).toBe(true);

    // Oversized requested bounds are clamped strictly to server ceilings
    const clamped = readIdeaContext(f.makeCtx(), {
      actor: f.agents.threadA.key,
      idea: bigIdea.id,
      findingsLimit: 99999,
      maxPlanChars: 999999,
      maxDescriptionChars: 999999,
      maxRationaleChars: 999999,
      maxFindingChars: 999999,
    });
    expect(clamped.bounds).toMatchObject({
      findingsLimit: IDEA_CONTEXT_BOUNDS.maxFindingsLimit,
      maxPlanChars: IDEA_CONTEXT_BOUNDS.maxPlanChars,
      maxDescriptionChars: IDEA_CONTEXT_BOUNDS.maxDescriptionChars,
      maxRationaleChars: IDEA_CONTEXT_BOUNDS.maxRationaleChars,
      maxFindingChars: IDEA_CONTEXT_BOUNDS.maxFindingChars,
    });
    expect(clamped.target.findings).toHaveLength(IDEA_CONTEXT_BOUNDS.maxFindingsLimit);
    expect(clamped.target.plan).toHaveLength(IDEA_CONTEXT_BOUNDS.maxPlanChars);
    expect(clamped.target.planTruncated).toBe(true);

    // Tighter requested bounds are respected
    const tight = readIdeaContext(f.makeCtx(), {
      actor: f.agents.threadA.key,
      idea: bigIdea.id,
      findingsLimit: 2,
      maxPlanChars: 25,
      maxFindingChars: 12,
    });
    expect(tight.target.findings).toHaveLength(2);
    expect(tight.target.findings[0]!.text).toHaveLength(12);
    expect(tight.target.plan).toHaveLength(25);
  });

  it("causes zero side effects on read: no DB writes, no inbox pickup/read_at mutations, no wakes or refreshes", async () => {
    const f = buildFixture();
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { now: T0 + 50 });

    // Seed unread queued messages in inbox for BOTH threadA and threadB.
    const msgA = f.reg.logMessage({
      from_agent_id: f.id(f.agents.orch1),
      to_agent_id: f.id(f.agents.threadA),
      text: "unread for A",
      sent_at: T0 + 60,
      via: "am",
      outcome: "queued",
      error: null,
    });
    const msgB = f.reg.logMessage({
      from_agent_id: f.id(f.agents.orch1),
      to_agent_id: f.id(f.agents.threadB),
      text: "unread for B",
      sent_at: T0 + 61,
      via: "am",
      outcome: "queued",
      error: null,
    });

    const tables = [
      "agents",
      "messages",
      "status_events",
      "workstreams",
      "workstream_threads",
      "agent_tasks",
      "ideas",
      "idea_findings",
      "agent_ideas",
      "parent_changes",
      "dispatch_workers",
      "idea_links",
    ];
    const snapshotDbState = () => ({
      counts: Object.fromEntries(
        tables.map((t) => [t, (f.reg.getDatabase().prepare(`select count(*) as n from ${t}`).get() as { n: number }).n]),
      ),
      messages: f.reg.getDatabase().prepare("select id, read_at, outcome from messages order by id").all(),
      links: f.reg.ideaLinks.listLinks(),
    });
    const before = snapshotDbState();

    const base = await startHttpServer(f.makeCtx, f.spies.refresh);

    // Unauthenticated request rejected with 401
    const unauth = await fetch(`${base}/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaB.id}`);
    expect(unauth.status).toBe(401);

    // POST to /api/act/idea-context rejected with 405
    const badMethod = await reqJson(base, "POST", "/api/act/idea-context", {});
    expect(badMethod.status).toBe(405);

    // Allowed read via HTTP
    const ok = await reqJson(
      base,
      "GET",
      `/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaB.id}`,
    );
    expect(ok.status).toBe(200);
    const payload = ok.data as unknown as IdeaContextResponse;
    expect(payload.relationship).toBe("collab");
    expect(payload.target.id).toBe(f.ideas.ideaB.id);

    // Denied cross-workstream read via HTTP
    const denied = await reqJson(
      base,
      "GET",
      `/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaWs2.id}`,
    );
    expect(denied.status).toBe(403);

    // Assert zero side effects across DB, unread messages, wakes, prompts, dispatch, and refresh!
    const after = snapshotDbState();
    expect(after).toEqual(before);
    expect(f.reg.inbox(f.id(f.agents.threadA)).map((m) => m.id)).toEqual([msgA.id]);
    expect(f.reg.inbox(f.id(f.agents.threadB)).map((m) => m.id)).toEqual([msgB.id]);
    expect(f.spies.prompt).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.confirmClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.dispatchWorker).not.toHaveBeenCalled();
    expect(f.spies.refresh).not.toHaveBeenCalled();
  });

  it("wires HTTP lifecycle for agent propose -> user approve -> context read -> user revoke -> denied", async () => {
    const f = buildFixture();
    const base = await startHttpServer(f.makeCtx, f.spies.refresh);

    // Agent proposes A <-> B
    const prop = await reqJson(base, "POST", "/api/act/idea-links", {
      actor: f.agents.orch1.key,
      ideaA: f.ideas.ideaB.id,
      ideaB: f.ideas.ideaA.id,
      why: "shared ablation",
    });
    expect(prop.status).toBe(200);
    const link = prop.data.link as { id: string; status: string; revision: number; ideaAId: string; ideaBId: string };
    expect(link.status).toBe("proposed");
    expect(link.ideaAId < link.ideaBId).toBe(true);

    // Pending link denied
    const whilePending = await reqJson(
      base,
      "GET",
      `/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaB.id}`,
    );
    expect(whilePending.status).toBe(403);

    // User approves via HTTP
    const app = await reqJson(base, "POST", `/api/idea-links/${link.id}/approve`, { expectedRevision: link.revision });
    expect(app.status).toBe(200);
    expect(app.data.status).toBe("approved");

    // Context read succeeds
    const allowed = await reqJson(
      base,
      "GET",
      `/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaB.id}`,
    );
    expect(allowed.status).toBe(200);

    // User revokes via HTTP
    const rev = await reqJson(base, "POST", `/api/idea-links/${link.id}/revoke`, { expectedRevision: Number(app.data.revision) });
    expect(rev.status).toBe(200);
    expect(rev.data.status).toBe("revoked");

    // Context read immediately denied
    const afterRevoke = await reqJson(
      base,
      "GET",
      `/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaB.id}`,
    );
    expect(afterRevoke.status).toBe(403);
  });

  it("rejects stale DELETE after re-approval or revoke/approve/revoke and preserves current revoked removal with zero wakes", async () => {
    const f = buildFixture();
    const base = await startHttpServer(f.makeCtx, f.spies.refresh);

    // Create approved link (rev 1) and revoke it (rev 2), as shown in Tab A and Tab B.
    const created = await reqJson(base, "POST", "/api/idea-links", {
      actor: "user",
      ideaA: f.ideas.ideaA.id,
      ideaB: f.ideas.ideaB.id,
      rationale: "two-tab test",
    });
    expect(created.status).toBe(200);
    const link = created.data.link as { id: string; status: string; revision: number };
    expect(link).toMatchObject({ status: "approved", revision: 1 });

    // Deleting an approved link fails with 409.
    const delWhileApproved = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: 1 });
    expect(delWhileApproved.status).toBe(409);

    const rev2 = await reqJson(base, "POST", `/api/idea-links/${link.id}/revoke`, { expectedRevision: 1 });
    expect(rev2.status).toBe(200);
    expect(rev2.data).toMatchObject({ status: "revoked", revision: 2 });

    // 1. Stale re-approval: Tab B re-approves -> rev 3; Tab A deletes at stale rev 2 -> 409, link stays approved.
    const rev3 = await reqJson(base, "POST", `/api/idea-links/${link.id}/approve`, { expectedRevision: 2 });
    expect(rev3.status).toBe(200);
    expect(rev3.data).toMatchObject({ status: "approved", revision: 3 });

    const staleDeleteAfterReapprove = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: 2 });
    expect(staleDeleteAfterReapprove.status).toBe(409);
    expect(f.reg.ideaLinks.getLink(link.id)).toMatchObject({ status: "approved", revision: 3 });

    // Read-only idea-context still works for the re-approved link with zero wakes.
    const ctxAfterConflict = await reqJson(
      base,
      "GET",
      `/api/act/idea-context?actor=${encodeURIComponent(f.agents.threadA.key)}&idea=${f.ideas.ideaB.id}`,
    );
    expect(ctxAfterConflict.status).toBe(200);

    // 2. Revoke -> approve -> revoke sequence with stale revision: Tab B revokes to rev 4; Tab A deletes at rev 2 -> 409.
    const rev4 = await reqJson(base, "POST", `/api/idea-links/${link.id}/revoke`, { expectedRevision: 3 });
    expect(rev4.status).toBe(200);
    expect(rev4.data).toMatchObject({ status: "revoked", revision: 4 });

    const staleDeleteBody = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: 2 });
    expect(staleDeleteBody.status).toBe(409);
    const staleDeleteQuery = await reqJson(base, "DELETE", `/api/idea-links/${link.id}?expectedRevision=2`);
    expect(staleDeleteQuery.status).toBe(409);
    expect(f.reg.ideaLinks.getLink(link.id)).toMatchObject({ status: "revoked", revision: 4 });

    // Omitted or null expectedRevision rejected with 400 before any mutation; newer rev-4 revoked row survives.
    const omittedRev = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`);
    expect(omittedRev.status).toBe(400);
    const emptyBodyRev = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, {});
    expect(emptyBodyRev.status).toBe(400);
    const nullRev = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: null });
    expect(nullRev.status).toBe(400);
    const nullPlusQueryRev = await reqJson(base, "DELETE", `/api/idea-links/${link.id}?expectedRevision=4`, { expectedRevision: null });
    expect(nullPlusQueryRev.status).toBe(400);
    const badRev = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: 0 });
    expect(badRev.status).toBe(400);
    expect(f.reg.ideaLinks.getLink(link.id)).toMatchObject({ status: "revoked", revision: 4 });

    // 3. Successful current removal at rev 4.
    const removed = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: 4 });
    expect(removed.status).toBe(200);
    expect(removed.data).toEqual({ id: link.id });
    expect(f.reg.ideaLinks.getLink(link.id)).toBeUndefined();

    // Deleting again returns 404.
    const afterDelete = await reqJson(base, "DELETE", `/api/idea-links/${link.id}`, { expectedRevision: 4 });
    expect(afterDelete.status).toBe(404);

    // Zero wakes/dispatches throughout.
    expect(f.spies.prompt).not.toHaveBeenCalled();
    expect(f.spies.queueCodexNotice).not.toHaveBeenCalled();
    expect(f.spies.sendClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.confirmClaudeNotice).not.toHaveBeenCalled();
    expect(f.spies.dispatchWorker).not.toHaveBeenCalled();
  });

  it("denies stale-snapshot detached thread immediately and excludes proposed/revoked/pending-new entries from linkedIdeas", () => {
    const f = buildFixture();
    const extraC = f.reg.addIdea(f.ws1.id, "Idea C", "", "user", false, T0 + 25);
    const extraD = f.reg.addIdea(f.ws1.id, "Idea D", "", "user", false, T0 + 26);

    // Approved A<->B, Proposed A<->C, Revoked A<->D
    f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, f.ideas.ideaB.id, { now: T0 + 30 });
    f.reg.ideaLinks.proposeLink(f.ideas.ideaA.id, extraC.id, { by: f.id(f.agents.orch1), now: T0 + 31 });
    const linkAD = f.reg.ideaLinks.createApprovedLink(f.ideas.ideaA.id, extraD.id, { now: T0 + 32 }).link;
    f.reg.ideaLinks.revokeLink(linkAD.id, { now: T0 + 33 });

    // Capture context snapshot BEFORE unlinking threadA in DB
    const staleCtx = f.makeCtx();

    // Reading A via B returns only approved/canonical neighbors in linkedIdeas (never proposed C, revoked D, or pendingNew)
    const fromB = readIdeaContext(staleCtx, { actor: f.agents.threadB.key, idea: f.ideas.ideaA.id });
    const neighborIds = fromB.target.linkedIdeas.map((n) => n.id);
    expect(neighborIds).toContain(f.ws1.id);
    expect(neighborIds).toContain(f.ideas.ideaChild.id);
    expect(neighborIds).toContain(f.ideas.ideaB.id);
    expect(neighborIds).not.toContain(extraC.id);
    expect(neighborIds).not.toContain(extraD.id);
    expect(neighborIds).not.toContain(f.ideas.ideaPendingNew.id);

    // Unlink threadA in DB without refreshing snapshot -> staleCtx must still deny immediately!
    f.reg.setAgentIdea(f.id(f.agents.threadA), null, "user", T0 + 40);
    expect(() => readIdeaContext(staleCtx, { actor: f.agents.threadA.key, idea: f.ideas.ideaB.id })).toThrow(/not linked to an idea/);
  });
});
