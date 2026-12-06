// M2b regression suite: EN/KO deterministic router scoring & Korean particle stripping,
// Auto ambiguity gating, eligible destination filtering (no workers/advisors/unlinked/stopped),
// authenticated human send contract (from_agent_id=null, live revalidation, same-kind replacement rejection,
// idempotent draftId, distinct delivery states), HTTP routes, and FixtureStore parity.

import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Registry, RegistryError } from "../server/registry.ts";
import {
  findRouterTargets,
  getRouterSendStatus,
  sendRouterMessage,
  type RouterActionContext,
} from "../server/routerActions.ts";
import { handleRouterRoute } from "../server/routerRoutes.ts";
import {
  listEligibleRouterDestinations,
  OLDER_TRANSCRIPT_AGE_MS,
  scoreRouterCandidates,
  stripKoreanParticle,
  tokenizeRouterText,
} from "../shared/router.ts";
import type { AgentView, IdeaView, TranscriptSearchHit, WorkstreamView } from "../shared/types.ts";
import { findRouterTargets as apiFind, readRouterStatus as apiStatus, sendRouterMessage as apiSend } from "../web/src/api.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";

afterEach(() => {
  setRuntimeFixtureForTest(null);
  vi.restoreAllMocks();
});

function makeAgent(partial: Partial<AgentView> & Pick<AgentView, "id" | "key" | "source" | "kind" | "title">): AgentView {
  return {
    status: "idle",
    projects: [],
    lastActivityAt: 1_700_000_000_000,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...partial,
  };
}

function makeIdea(id: string, workstreamId: string, name: string, pending: IdeaView["pending"] = null): IdeaView {
  return {
    id,
    workstreamId,
    parentId: null,
    name,
    description: "",
    status: "open",
    pending,
    latestFinding: null,
    rationale: null,
    pendingReason: null,
    proposedBy: null,
    proposedAt: null,
    hasPlan: false,
  };
}

describe("M2b EN/KO router scoring, particle stripping & Auto ambiguity gates", () => {
  it("strips Korean particles conservatively and scores EN/KO queries over eligible linked destinations only", () => {
    expect(stripKoreanParticle("인스펙터에서")).toBe("인스펙터");
    expect(stripKoreanParticle("배포를")).toBe("배포");
    expect(stripKoreanParticle("권한이")).toBe("권한");
    // Short 2-char Hangul words are never over-stripped.
    expect(stripKoreanParticle("배포")).toBe("배포");
    expect(tokenizeRouterText("인스펙터에서 레이아웃을 확인")).toContain("인스펙터");
    expect(tokenizeRouterText("인스펙터에서 레이아웃을 확인")).toContain("레이아웃");

    const ws: WorkstreamView = {
      id: "ws-1",
      name: "Atlas Shell",
      mainId: "ag-main",
      threadIds: ["ag-main", "ag-inspector", "ag-deploy"],
      orchestratorId: "ag-orch",
    };
    const ideas: IdeaView[] = [
      makeIdea("idea-insp", ws.id, "반응형 인스펙터 레이아웃"),
      makeIdea("idea-dep", ws.id, "프로덕션 배포 파이프라인"),
      makeIdea("idea-pend", ws.id, "Pending Unapproved Idea", "new"),
    ];
    const agents: AgentView[] = [
      makeAgent({
        id: "ag-main",
        key: "codex-app:t-main",
        source: "codex-app",
        kind: "codex",
        title: "Atlas Main Thread",
        location: { kind: "app", source: "codex-app" },
        app: { id: "t-main", model: null },
      }),
      makeAgent({
        id: "ag-inspector",
        key: "claude-app:local_insp",
        source: "claude-app",
        kind: "claude",
        title: "Inspector Layout Design",
        ideaId: "idea-insp",
        location: { kind: "app", source: "claude-app" },
        app: { id: "local_insp", model: null, cliSessionId: "cli-insp" },
      }),
      makeAgent({
        id: "ag-deploy",
        key: "codex-app:t-deploy",
        source: "codex-app",
        kind: "codex",
        title: "Deployment Pipeline",
        ideaId: "idea-dep",
        location: { kind: "app", source: "codex-app" },
        app: { id: "t-deploy", model: null },
      }),
      // Ineligible destinations that MUST NEVER be targeted:
      makeAgent({
        id: "ag-worker",
        key: "codex:w-1",
        source: "herdr",
        kind: "codex",
        title: "Inspector Layout Worker",
        role: "executor",
        ideaId: "idea-insp",
        location: { kind: "herdr", paneId: "w1:p2" },
        herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "w1:t1", name: "wrk", focused: false, agentSession: "w-1" },
      }),
      makeAgent({
        id: "ag-orch",
        key: "codex:orch-1",
        source: "herdr",
        kind: "codex",
        title: "Atlas Orchestrator",
        role: "orchestrator",
        location: { kind: "herdr", paneId: "w1:p1" },
        herdr: { paneId: "w1:p1", workspaceId: "w1", tabId: "w1:t1", name: "orch", focused: false, agentSession: "orch-1" },
      }),
      makeAgent({
        id: "ag-unlinked",
        key: "codex-app:t-unlinked",
        source: "codex-app",
        kind: "codex",
        title: "Inspector Layout Unlinked",
        location: { kind: "app", source: "codex-app" },
        app: { id: "t-unlinked", model: null },
      }),
      makeAgent({
        id: "ag-stopped",
        key: "codex:stopped-1",
        source: "herdr",
        kind: "codex",
        title: "Inspector Layout Stopped",
        ideaId: "idea-insp",
        stopped: { paneId: "w1:p9", agentSession: "stopped-1", stoppedAt: 1_700_000_000_000 },
      }),
    ];

    const eligible = listEligibleRouterDestinations(agents, [ws], ideas);
    expect(eligible.map((d) => d.agent.id).sort()).toEqual(["ag-deploy", "ag-inspector", "ag-main"]);

    // Unambiguous Korean query with particles -> matches ag-inspector and unlocks Auto!
    const koRes = scoreRouterCandidates({ query: "인스펙터에서 레이아웃을 확인해줘", agents, workstreams: [ws], ideas });
    expect(koRes.candidates[0]?.agentId).toBe("ag-inspector");
    expect(koRes.autoEligible).toBe(true);
    expect(koRes.ambiguityReason).toBeNull();

    // Unambiguous English query -> matches ag-deploy and unlocks Auto!
    const enRes = scoreRouterCandidates({ query: "Deployment Pipeline check", agents, workstreams: [ws], ideas });
    expect(enRes.candidates[0]?.agentId).toBe("ag-deploy");
    expect(enRes.autoEligible).toBe(true);

    // Ambiguous query (matches two candidates closely) -> Auto MUST be gated off!
    const ambigAgents: AgentView[] = [
      makeAgent({
        id: "ag-a",
        key: "codex-app:a",
        source: "codex-app",
        kind: "codex",
        title: "Auth Token Refresh",
        ideaId: "idea-a",
        location: { kind: "app", source: "codex-app" },
        app: { id: "a", model: null },
      }),
      makeAgent({
        id: "ag-b",
        key: "codex-app:b",
        source: "codex-app",
        kind: "codex",
        title: "Auth Token Audit",
        ideaId: "idea-b",
        location: { kind: "app", source: "codex-app" },
        app: { id: "b", model: null },
      }),
    ];
    const ambigWs: WorkstreamView = { id: "ws-amb", name: "Security", mainId: null, threadIds: ["ag-a", "ag-b"], orchestratorId: null };
    const ambigIdeas = [makeIdea("idea-a", "ws-amb", "Auth Token Refresh"), makeIdea("idea-b", "ws-amb", "Auth Token Audit")];
    const ambigRes = scoreRouterCandidates({
      query: "Auth Token",
      agents: ambigAgents,
      workstreams: [ambigWs],
      ideas: ambigIdeas,
    });
    expect(ambigRes.candidates).toHaveLength(2);
    expect(ambigRes.autoEligible).toBe(false);
    expect(ambigRes.ambiguityReason).toMatch(/ambiguous/i);

    // Older transcript match (>24h) -> requires explicit confirmation, Auto MUST be gated off!
    const now = 1_700_500_000_000;
    const oldHit: TranscriptSearchHit = {
      seq: 1,
      sessionId: "codex:t-main",
      provider: "codex",
      role: "assistant",
      snippet: "Legacy migration checklist note",
      body: "Legacy migration checklist note",
      at: now - OLDER_TRANSCRIPT_AGE_MS - 3_600_000,
      agentKey: "codex-app:t-main",
      agentTitle: "Atlas Main Thread",
      workstreamId: ws.id,
      ideaId: null,
    };
    const oldMatch = scoreRouterCandidates({
      query: "legacy migration checklist",
      agents,
      workstreams: [ws],
      ideas,
      transcriptHits: [oldHit],
      now,
    });
    expect(oldMatch.candidates[0]?.agentId).toBe("ag-main");
    expect(oldMatch.candidates[0]?.matchSource).toBe("older_transcript");
    expect(oldMatch.candidates[0]?.requiresConfirmation).toBe(true);
    expect(oldMatch.autoEligible).toBe(false);
  });
});

describe("M2b authenticated human send contract, live revalidation & delivery states", () => {
  it("enforces human authorship (from_agent_id=null), idempotency, same-kind replacement rejection, distinct delivery states, and HTTP + FixtureStore parity", async () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Router WS", null);
    const idea = reg.addIdea(ws.id, "Responsive Inspector", "", "user", false);

    const agCodex = makeAgent({
      id: "ag-codex",
      key: "codex-app:codex-1",
      source: "codex-app",
      kind: "codex",
      title: "Responsive Inspector Thread",
      ideaId: idea.id,
      location: { kind: "app", source: "codex-app" },
      app: { id: "codex-1", model: null },
    });
    const agAgy = makeAgent({
      id: "ag-agy",
      key: "agy-app:agy-1",
      source: "agy-app",
      kind: "agy",
      title: "Antigravity Main",
      location: { kind: "app", source: "agy-app" },
      app: { id: "agy-1", model: null },
    });
    const agPane = makeAgent({
      id: "ag-pane",
      key: "claude:pane-sess-1",
      source: "herdr",
      kind: "claude",
      title: "Claude Terminal Thread",
      ideaId: idea.id,
      location: { kind: "herdr", paneId: "w2:p1" },
      herdr: { paneId: "w2:p1", workspaceId: "w2", tabId: "w2:t1", name: "t", focused: false, agentSession: "pane-sess-1" },
    });
    const agWorker = makeAgent({
      id: "ag-worker",
      key: "codex:wrk-1",
      source: "herdr",
      kind: "codex",
      title: "Worker Pane",
      role: "executor",
      ideaId: idea.id,
      location: { kind: "herdr", paneId: "w2:p2" },
      herdr: { paneId: "w2:p2", workspaceId: "w2", tabId: "w2:t1", name: "w", focused: false, agentSession: "wrk-1" },
    });

    const wsView: WorkstreamView = {
      id: ws.id,
      name: ws.name,
      mainId: agAgy.id,
      threadIds: [agAgy.id, agCodex.id, agPane.id],
      orchestratorId: null,
    };
    const ideaView = makeIdea(idea.id, ws.id, idea.name);
    let liveAgents = [agCodex, agAgy, agPane, agWorker];
    let codexWakeCalls = 0;
    let promptCalls = 0;
    let liveKindOverride: string | null = "claude";

    const makeCtx = (): RouterActionContext => ({
      registry: reg,
      agents: liveAgents,
      workstreams: [wsView],
      ideas: [ideaView],
      parentOf: new Map(),
      prompt: async () => {
        promptCalls++;
      },
      queueCodexNotice: async () => {
        codexWakeCalls++;
      },
      liveAgentKind: async () => liveKindOverride,
      now: () => 1_700_000_000_000,
    });

    // 1. Codex app send -> notice_attempted, from_agent_id = null, idempotent draftId retry!
    const send1 = await sendRouterMessage(makeCtx(), {
      draftId: "draft-codex-1",
      targetAgentId: agCodex.id,
      expectedWorkstreamId: ws.id,
      expectedIdeaId: idea.id,
      expectedProvider: "codex-app",
      expectedKind: "codex",
      expectedSessionId: "codex-1",
      text: "Check inspector width",
      mode: "send",
      confirmed: true,
    });
    expect(send1.deduplicated).toBe(false);
    expect(send1.deliveryState).toBe("notice_attempted");
    expect(codexWakeCalls).toBe(1);
    const dbMsg = reg.getDatabase().prepare("select from_agent_id, via from messages where id = ?").get(send1.messageId) as {
      from_agent_id: string | null;
      via: string;
    };
    expect(dbMsg.from_agent_id).toBeNull(); // Human authorship preserved, NEVER spoofs Main!

    // Retrying same draftId -> deduplicated, zero extra wake calls!
    const retry1 = await sendRouterMessage(makeCtx(), {
      draftId: "draft-codex-1",
      targetAgentId: agCodex.id,
      expectedWorkstreamId: ws.id,
      expectedIdeaId: idea.id,
      expectedProvider: "codex-app",
      expectedKind: "codex",
      expectedSessionId: "codex-1",
      text: "Check inspector width",
      mode: "send",
      confirmed: true,
    });
    expect(retry1.deduplicated).toBe(true);
    expect(retry1.messageId).toBe(send1.messageId);
    expect(codexWakeCalls).toBe(1);

    // Status transitions notice_attempted -> picked_up ONLY after agent inbox pickup (messages.read_at != null)
    expect(getRouterSendStatus(reg.getDatabase(), "draft-codex-1").deliveryState).toBe("notice_attempted");
    reg.markRead([send1.messageId], 1_700_000_010_000);
    const picked = getRouterSendStatus(reg.getDatabase(), "draft-codex-1");
    expect(picked.deliveryState).toBe("picked_up");
    expect(picked.deliveryNote).toMatch(/does not imply a reply/i);

    // 2. Antigravity desktop send -> queued (no wake notice channel)
    const agySend = await sendRouterMessage(makeCtx(), {
      draftId: "draft-agy-1",
      targetAgentId: agAgy.id,
      expectedWorkstreamId: ws.id,
      expectedIdeaId: null,
      expectedProvider: "agy-app",
      expectedKind: "agy",
      expectedSessionId: "agy-1",
      text: "Status update",
      mode: "send",
      confirmed: true,
    });
    expect(agySend.deliveryState).toBe("queued");

    // 3. Herdr pane send -> submitted; bare shell or same-kind session replacement -> REJECTED with 409!
    const paneSend = await sendRouterMessage(makeCtx(), {
      draftId: "draft-pane-1",
      targetAgentId: agPane.id,
      expectedWorkstreamId: ws.id,
      expectedIdeaId: idea.id,
      expectedProvider: "herdr",
      expectedKind: "claude",
      expectedSessionId: "pane-sess-1",
      expectedPaneId: "w2:p1",
      text: "Run layout check",
      mode: "send",
      confirmed: true,
    });
    expect(paneSend.deliveryState).toBe("submitted");
    expect(promptCalls).toBe(1);

    // Same-kind replacement (different Claude session took over w2:p1!) -> 409 rejected, zero prompt sent!
    liveAgents = liveAgents.map((a) =>
      a.id === agPane.id
        ? { ...a, herdr: { ...a.herdr!, agentSession: "pane-sess-REPLACED" } }
        : a,
    );
    await expect(
      sendRouterMessage(makeCtx(), {
        draftId: "draft-pane-replaced",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr",
        expectedKind: "claude",
        expectedSessionId: "pane-sess-1",
        expectedPaneId: "w2:p1",
        text: "Should not reach replaced session",
        mode: "send",
        confirmed: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(promptCalls).toBe(1);

    // Targeting a worker -> 409 rejected!
    await expect(
      sendRouterMessage(makeCtx(), {
        draftId: "draft-worker-reject",
        targetAgentId: agWorker.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr",
        expectedKind: "codex",
        text: "Should never target worker",
        mode: "send",
        confirmed: true,
      }),
    ).rejects.toBeInstanceOf(RegistryError);

    // Bare shell (liveAgentKind === null) -> 409 rejected!
    liveKindOverride = null;
    await expect(
      sendRouterMessage(makeCtx(), {
        draftId: "draft-shell-reject",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr",
        expectedKind: "claude",
        expectedSessionId: "pane-sess-REPLACED",
        expectedPaneId: "w2:p1",
        text: "Never type into bare shell",
        mode: "send",
        confirmed: true,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 4. Uncertain delivery outcome when Codex wake notice fails
    const uncertainCtx: RouterActionContext = {
      ...makeCtx(),
      queueCodexNotice: async () => {
        throw new Error("codex socket unreachable");
      },
    };
    const uncertainSend = await sendRouterMessage(uncertainCtx, {
      draftId: "draft-uncertain-1",
      targetAgentId: agCodex.id,
      expectedWorkstreamId: ws.id,
      expectedIdeaId: idea.id,
      expectedProvider: "codex-app",
      expectedKind: "codex",
      expectedSessionId: "codex-1",
      text: "Uncertain wake test",
      mode: "send",
      confirmed: true,
    });
    expect(uncertainSend.deliveryState).toBe("uncertain");

    // 5. Real HTTP route test
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleRouterRoute(
        {
          actionContext: makeCtx,
          refresh: async () => {},
          sendJson: (r, status, body) => {
            r.writeHead(status, { "content-type": "application/json" });
            r.end(JSON.stringify(body));
          },
          readJson: async (r) => {
            const chunks: Buffer[] = [];
            for await (const c of r) chunks.push(c as Buffer);
            return JSON.parse(Buffer.concat(chunks).toString("utf8"));
          },
        },
        req,
        res,
        url,
        req.method ?? "GET",
      );
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const findRes = await fetch(`${base}/api/router/find`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "Responsive Inspector" }),
      });
      expect(findRes.status).toBe(200);
      const found = (await findRes.json()) as { candidates: Array<{ agentId: string }> };
      expect(found.candidates[0]?.agentId).toBe(agCodex.id);

      const statusRes = await fetch(`${base}/api/router/status?draftId=draft-codex-1`);
      expect(statusRes.status).toBe(200);
      expect(((await statusRes.json()) as { deliveryState: string }).deliveryState).toBe("picked_up");
    } finally {
      server.close();
      reg.close();
    }

    // 6. FixtureStore parity with zero fetch calls
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const dataset = loadFixtureDataset("default")!;
    const store = new FixtureStore(dataset);
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const fxFind = await apiFind({ query: "Responsive Inspector Design" });
    expect(fxFind.candidates[0]?.agentId).toBe("ag-ord-idea-ui");
    const top = fxFind.candidates[0]!;
    const fxSend = await apiSend({
      draftId: "fx-draft-1",
      targetAgentId: top.agentId,
      expectedWorkstreamId: top.workstreamId,
      expectedIdeaId: top.ideaId,
      expectedProvider: top.provider,
      expectedKind: top.kind,
      expectedSessionId: top.liveSessionId,
      expectedPaneId: top.livePaneId,
      text: "Fixture routed check",
      mode: "send",
      confirmed: true,
    });
    expect(fxSend.deliveryState).toBe("notice_attempted");
    const fxRetry = await apiSend({
      draftId: "fx-draft-1",
      targetAgentId: top.agentId,
      expectedWorkstreamId: top.workstreamId,
      expectedIdeaId: top.ideaId,
      expectedProvider: top.provider,
      expectedKind: top.kind,
      expectedSessionId: top.liveSessionId,
      expectedPaneId: top.livePaneId,
      text: "Fixture routed check",
      mode: "send",
      confirmed: true,
    });
    expect(fxRetry.deduplicated).toBe(true);
    const fxStatus = await apiStatus("fx-draft-1");
    expect(fxStatus.deliveryState).toBe("notice_attempted");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Direct call to findRouterTargets smoke check
    expect(typeof findRouterTargets).toBe("function");
  });
});
