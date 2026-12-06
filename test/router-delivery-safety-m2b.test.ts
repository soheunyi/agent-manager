// M2b delivery safety regression suite:
// 1. Durable `draftId` claim inside BEGIN IMMEDIATE BEFORE any transport side effect
//    (concurrent retries never double-deliver, crash/interrupted in_flight & uncertain errors stay durable,
//    deterministic pre-delivery `agent_blocked` releases claim cleanly, additive migration of legacy table).
// 2. Final `herdr` preflight verifies live session (`liveAgentSession`) alongside `liveAgentKind`,
//    rejecting post-snapshot same-kind pane replacements with 409 before claiming or typing.

import { describe, expect, it } from "vitest";
import { HerdrError } from "../server/herdr.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import {
  ensureRouterSendTable,
  getRouterSendStatus,
  sendRouterMessage,
  type RouterActionContext,
} from "../server/routerActions.ts";
import type { AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";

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

function makeIdea(id: string, workstreamId: string, name: string): IdeaView {
  return {
    id,
    workstreamId,
    parentId: null,
    name,
    description: "",
    status: "open",
    pending: null,
    latestFinding: null,
    rationale: null,
    pendingReason: null,
    proposedBy: null,
    proposedAt: null,
    hasPlan: false,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setupFixture() {
  const reg = new Registry(":memory:");
  const ws = reg.createWorkstream("Delivery Safety WS", null);
  const idea = reg.addIdea(ws.id, "Router Hardening", "", "user", false);

  const agPane = makeAgent({
    id: "ag-codex-pane",
    key: "codex:codex-sess-1",
    source: "herdr",
    kind: "codex",
    title: "Codex Terminal Thread",
    ideaId: idea.id,
    session: { product: "codex", id: "codex-sess-1" },
    location: { kind: "herdr", paneId: "w4:p1" },
    herdr: {
      paneId: "w4:p1",
      workspaceId: "w4",
      tabId: "w4:t1",
      name: "codex-thread",
      focused: false,
      agentSession: "codex-sess-1",
    },
  });

  const agDesktop = makeAgent({
    id: "ag-codex-app",
    key: "codex-app:app-thread-1",
    source: "codex-app",
    kind: "codex",
    title: "Codex Desktop Main",
    location: { kind: "app", source: "codex-app" },
    app: { id: "app-thread-1", model: null },
  });

  const wsView: WorkstreamView = {
    id: ws.id,
    name: ws.name,
    mainId: agDesktop.id,
    threadIds: [agDesktop.id, agPane.id],
    orchestratorId: null,
  };
  const ideaView = makeIdea(idea.id, ws.id, idea.name);

  return { reg, ws, idea, agPane, agDesktop, wsView, ideaView };
}

describe("M2b durable draftId claim before side effects", () => {
  it("prevents double delivery on concurrent retries with the same draftId (herdr pane)", async () => {
    const { reg, ws, idea, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      const gate = deferred<void>();
      let promptCalls = 0;

      const makeCtx = (): RouterActionContext => ({
        registry: reg,
        agents: [agDesktop, agPane],
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async () => {
          promptCalls++;
          await gate.promise;
        },
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => "codex-sess-1",
        now: () => 1_700_100_000_000,
      });

      const req = {
        draftId: "draft-concurrent-pane-1",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr" as const,
        expectedKind: "codex",
        expectedSessionId: "codex-sess-1",
        expectedPaneId: "w4:p1",
        text: "Run delivery safety check once",
        mode: "send" as const,
        confirmed: true,
      };

      const p1 = sendRouterMessage(makeCtx(), req);
      const p2 = sendRouterMessage(makeCtx(), req);
      const both = Promise.allSettled([p1, p2]);

      // Yield microtasks so p1 reaches ctx.prompt and p2 hits the durable in_flight claim.
      await new Promise((r) => setTimeout(r, 15));

      expect(promptCalls).toBe(1);
      // While in-flight, durable status surfaces "uncertain".
      const midStatus = getRouterSendStatus(reg.getDatabase(), req.draftId);
      expect(midStatus.deliveryState).toBe("uncertain");
      expect(midStatus.messageId).toBe(0);

      // Release transport and inspect both concurrent callers.
      gate.resolve();
      const [r1, r2] = await both;

      const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
      const rejected = [r1, r2].filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const winner = fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof sendRouterMessage>>>;
      expect(winner.value.deliveryState).toBe("submitted");
      expect(winner.value.deduplicated).toBe(false);

      const loser = rejected[0] as PromiseRejectedResult;
      expect(loser.reason).toBeInstanceOf(RegistryError);
      expect((loser.reason as RegistryError).status).toBe(409);
      expect((loser.reason as RegistryError).message).toMatch(/\/api\/router\/status/);

      expect(promptCalls).toBe(1);

      // Subsequent retry after completion deduplicates cleanly with zero extra prompt calls.
      const retry = await sendRouterMessage(makeCtx(), req);
      expect(retry.deduplicated).toBe(true);
      expect(retry.messageId).toBe(winner.value.messageId);
      expect(retry.deliveryState).toBe("submitted");
      expect(promptCalls).toBe(1);
    } finally {
      reg.close();
    }
  });

  it("prevents duplicate inbox rows and wake calls on concurrent desktop-app retries", async () => {
    const { reg, ws, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      const gate = deferred<void>();
      let wakeCalls = 0;

      const makeCtx = (): RouterActionContext => ({
        registry: reg,
        agents: [agDesktop, agPane],
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async () => {},
        queueCodexNotice: async () => {
          wakeCalls++;
          await gate.promise;
        },
        now: () => 1_700_100_000_000,
      });

      const req = {
        draftId: "draft-concurrent-app-1",
        targetAgentId: agDesktop.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: null,
        expectedProvider: "codex-app" as const,
        expectedKind: "codex",
        expectedSessionId: "app-thread-1",
        text: "Queue once only",
        mode: "send" as const,
        confirmed: true,
      };

      const p1 = sendRouterMessage(makeCtx(), req);
      const p2 = sendRouterMessage(makeCtx(), req);
      const both = Promise.allSettled([p1, p2]);
      await new Promise((r) => setTimeout(r, 15));

      expect(wakeCalls).toBe(1);
      expect(getRouterSendStatus(reg.getDatabase(), req.draftId).deliveryState).toBe("uncertain");

      gate.resolve();
      const results = await both;
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(wakeCalls).toBe(1);

      const countRow = reg
        .getDatabase()
        .prepare("select count(*) as n from messages where to_agent_id = ?")
        .get(agDesktop.id) as { n: number };
      expect(countRow.n).toBe(1);
    } finally {
      reg.close();
    }
  });

  it("blocks retries after a simulated crash (in_flight row) or uncertain transport error and reports uncertain status", async () => {
    const { reg, ws, idea, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      const db = reg.getDatabase();
      ensureRouterSendTable(db);

      // 1. Simulate a process crash mid-delivery leaving an in_flight row in router_sends.
      db.prepare(
        `insert into router_sends
           (draft_id, target_agent_id, target_title, workstream_id, workstream_name, idea_id, idea_name,
            provider, kind, message_id, delivery_state, delivery_note, sent_at, status)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'uncertain', 'Interrupted mid-delivery', ?, 'in_flight')`,
      ).run(
        "draft-crashed-1",
        agPane.id,
        agPane.title,
        ws.id,
        ws.name,
        idea.id,
        idea.name,
        "herdr",
        "codex",
        1_700_100_000_000,
      );

      let promptCalls = 0;
      const makeCtx = (promptImpl: () => Promise<void>): RouterActionContext => ({
        registry: reg,
        agents: [agDesktop, agPane],
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async () => {
          promptCalls++;
          await promptImpl();
        },
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => "codex-sess-1",
        now: () => 1_700_100_000_000,
      });

      await expect(
        sendRouterMessage(makeCtx(async () => {}), {
          draftId: "draft-crashed-1",
          targetAgentId: agPane.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: idea.id,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-sess-1",
          expectedPaneId: "w4:p1",
          text: "Do not redeliver after crash",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(promptCalls).toBe(0);
      expect(getRouterSendStatus(db, "draft-crashed-1").deliveryState).toBe("uncertain");

      // 2. Unexpected transport socket error keeps durable in_flight/uncertain record and prevents retry double-send.
      await expect(
        sendRouterMessage(
          makeCtx(async () => {
            throw new Error("ECONNRESET mid-write");
          }),
          {
            draftId: "draft-socket-err-1",
            targetAgentId: agPane.id,
            expectedWorkstreamId: ws.id,
            expectedIdeaId: idea.id,
            expectedProvider: "herdr",
            expectedKind: "codex",
            expectedSessionId: "codex-sess-1",
            expectedPaneId: "w4:p1",
            text: "Uncertain socket reset",
            mode: "send",
            confirmed: true,
          },
        ),
      ).rejects.toMatchObject({ status: 502 });
      expect(promptCalls).toBe(1);
      expect(getRouterSendStatus(db, "draft-socket-err-1").deliveryState).toBe("uncertain");

      await expect(
        sendRouterMessage(makeCtx(async () => {}), {
          draftId: "draft-socket-err-1",
          targetAgentId: agPane.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: idea.id,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-sess-1",
          expectedPaneId: "w4:p1",
          text: "Uncertain socket reset",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(promptCalls).toBe(1);

      // 3. Herdr timeout persists completed uncertain record and deduplicates retry without re-prompting.
      const timeoutRes = await sendRouterMessage(
        makeCtx(async () => {
          throw new HerdrError("timeout", "agent.prompt took more than 10000 ms");
        }),
        {
          draftId: "draft-timeout-1",
          targetAgentId: agPane.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: idea.id,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-sess-1",
          expectedPaneId: "w4:p1",
          text: "Timeout delivery",
          mode: "send",
          confirmed: true,
        },
      );
      expect(timeoutRes.deliveryState).toBe("uncertain");
      expect(promptCalls).toBe(2);
      expect(getRouterSendStatus(db, "draft-timeout-1").deliveryState).toBe("uncertain");

      const timeoutRetry = await sendRouterMessage(makeCtx(async () => {}), {
        draftId: "draft-timeout-1",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr",
        expectedKind: "codex",
        expectedSessionId: "codex-sess-1",
        expectedPaneId: "w4:p1",
        text: "Timeout delivery",
        mode: "send",
        confirmed: true,
      });
      expect(timeoutRetry.deduplicated).toBe(true);
      expect(timeoutRetry.deliveryState).toBe("uncertain");
      expect(promptCalls).toBe(2);
    } finally {
      reg.close();
    }
  });

  it("releases in_flight claim on deterministic pre-delivery agent_blocked refusal so retry works once unblocked", async () => {
    const { reg, ws, idea, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      let blocked = true;
      let promptCalls = 0;

      const makeCtx = (): RouterActionContext => ({
        registry: reg,
        agents: [agDesktop, agPane],
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async () => {
          promptCalls++;
          if (blocked) throw new HerdrError("agent_blocked", "waiting for approval");
        },
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => "codex-sess-1",
        now: () => 1_700_100_000_000,
      });

      const req = {
        draftId: "draft-blocked-then-ok",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr" as const,
        expectedKind: "codex",
        expectedSessionId: "codex-sess-1",
        expectedPaneId: "w4:p1",
        text: "Retry after approval",
        mode: "send" as const,
        confirmed: true,
      };

      await expect(sendRouterMessage(makeCtx(), req)).rejects.toMatchObject({ status: 409 });
      expect(promptCalls).toBe(1);

      // Claim was released cleanly so the user can retry with the same draftId once unblocked.
      expect(() => getRouterSendStatus(reg.getDatabase(), req.draftId)).toThrow(RegistryError);

      blocked = false;
      const ok = await sendRouterMessage(makeCtx(), req);
      expect(ok.deliveryState).toBe("submitted");
      expect(ok.deduplicated).toBe(false);
      expect(promptCalls).toBe(2);
    } finally {
      reg.close();
    }
  });

  it("migrates legacy router_sends tables additively without losing completed idempotency records", async () => {
    const { reg, ws, idea, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      const db = reg.getDatabase();
      // Create legacy table schema without the additive `status` column.
      db.exec(`
        create table router_sends (
          draft_id         text primary key,
          target_agent_id  text not null,
          target_title     text not null,
          workstream_id    text not null,
          workstream_name  text not null,
          idea_id          text,
          idea_name        text,
          provider         text not null,
          kind             text not null,
          message_id       integer not null,
          delivery_state   text not null,
          delivery_note    text not null default '',
          sent_at          integer not null
        );
      `);
      db.prepare(
        `insert into router_sends
           (draft_id, target_agent_id, target_title, workstream_id, workstream_name, idea_id, idea_name,
            provider, kind, message_id, delivery_state, delivery_note, sent_at)
         values ('legacy-draft-1', ?, ?, ?, ?, ?, ?, 'herdr', 'codex', 42, 'submitted', 'Legacy send', 1700000000000)`,
      ).run(agPane.id, agPane.title, ws.id, ws.name, idea.id, idea.name);

      let promptCalls = 0;
      const ctx: RouterActionContext = {
        registry: reg,
        agents: [agDesktop, agPane],
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async () => {
          promptCalls++;
        },
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => "codex-sess-1",
        now: () => 1_700_100_000_000,
      };

      const res = await sendRouterMessage(ctx, {
        draftId: "legacy-draft-1",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr",
        expectedKind: "codex",
        expectedSessionId: "codex-sess-1",
        expectedPaneId: "w4:p1",
        text: "Should replay legacy completed row",
        mode: "send",
        confirmed: true,
      });
      expect(res.deduplicated).toBe(true);
      expect(res.messageId).toBe(42);
      expect(res.deliveryState).toBe("submitted");
      expect(promptCalls).toBe(0);
    } finally {
      reg.close();
    }
  });
});

describe("M2b final herdr preflight liveAgentSession verification", () => {
  it("rejects post-snapshot same-kind pane replacement with 409, zero prompt calls, and preserves draft for retry", async () => {
    const { reg, ws, idea, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      let promptCalls = 0;
      let liveSession: string | null = "codex-sess-REPLACED-AFTER-SNAPSHOT";

      const makeCtx = (agents: AgentView[]): RouterActionContext => ({
        registry: reg,
        agents,
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async () => {
          promptCalls++;
        },
        // Pane STILL runs the same kind ("codex"), only the live session changed after snapshot!
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => liveSession,
        now: () => 1_700_100_000_000,
      });

      const staleReq = {
        draftId: "draft-same-kind-replace-1",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr" as const,
        expectedKind: "codex",
        expectedSessionId: "codex-sess-1",
        expectedPaneId: "w4:p1",
        text: "Never deliver to replaced same-kind session",
        mode: "send" as const,
        confirmed: true,
      };

      await expect(sendRouterMessage(makeCtx([agDesktop, agPane]), staleReq)).rejects.toMatchObject({
        status: 409,
      });
      expect(promptCalls).toBe(0);
      // Preflight ran BEFORE claiming draftId, so no stuck row was created.
      expect(() => getRouterSendStatus(reg.getDatabase(), staleReq.draftId)).toThrow(RegistryError);

      // Missing/unreadable live session at delivery time is also rejected with 409.
      liveSession = null;
      await expect(sendRouterMessage(makeCtx([agDesktop, agPane]), staleReq)).rejects.toMatchObject({
        status: 409,
      });
      expect(promptCalls).toBe(0);

      // After target refreshes to the new live session, retrying the preserved draftId delivers cleanly!
      liveSession = "codex-sess-REPLACED-AFTER-SNAPSHOT";
      const refreshedPane: AgentView = {
        ...agPane,
        key: "codex:codex-sess-REPLACED-AFTER-SNAPSHOT",
        session: { product: "codex", id: "codex-sess-REPLACED-AFTER-SNAPSHOT" },
        herdr: { ...agPane.herdr!, agentSession: "codex-sess-REPLACED-AFTER-SNAPSHOT" },
      };
      const ok = await sendRouterMessage(makeCtx([agDesktop, refreshedPane]), {
        ...staleReq,
        expectedSessionId: "codex-sess-REPLACED-AFTER-SNAPSHOT",
      });
      expect(ok.deliveryState).toBe("submitted");
      expect(ok.deduplicated).toBe(false);
      expect(promptCalls).toBe(1);
    } finally {
      reg.close();
    }
  });

  it("delivers cleanly on happy-path liveAgentKind + liveAgentSession match", async () => {
    const { reg, ws, idea, agPane, agDesktop, wsView, ideaView } = setupFixture();
    try {
      const seenPrompts: Array<{ paneId: string; text: string }> = [];
      const ctx: RouterActionContext = {
        registry: reg,
        agents: [agDesktop, agPane],
        workstreams: [wsView],
        ideas: [ideaView],
        parentOf: new Map(),
        prompt: async (paneId, text) => {
          seenPrompts.push({ paneId, text });
        },
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => "codex-sess-1",
        now: () => 1_700_100_000_000,
      };

      const res = await sendRouterMessage(ctx, {
        draftId: "draft-happy-session-1",
        targetAgentId: agPane.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: idea.id,
        expectedProvider: "herdr",
        expectedKind: "codex",
        expectedSessionId: "codex-sess-1",
        expectedPaneId: "w4:p1",
        text: "Verified live session delivery",
        mode: "send",
        confirmed: true,
      });

      expect(res.deliveryState).toBe("submitted");
      expect(res.deduplicated).toBe(false);
      expect(seenPrompts).toEqual([{ paneId: "w4:p1", text: "Verified live session delivery" }]);
    } finally {
      reg.close();
    }
  });
});
