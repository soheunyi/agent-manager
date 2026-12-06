// M2b identity preflight regression suite:
// 1. Linked herdr pane with snapshot `sessionUnknown=true`, live kind `codex`, live session `null`
//    is refused BEFORE claim/prompt (409, zero prompt calls, zero router_sends claim, draft preserved).
// 2. Both snapshot session and request expectedSessionId missing -> refused BEFORE claim/prompt (409).
// 3. Freshly observed Codex herdr pane with absent raw `agent_session` resolves via unique
//    `codexPaneSession` title/thread match (`resolveLiveHerdrPaneSession`) and delivers cleanly.
// 4. Post-snapshot Codex slot reuse (changed title, same kind `codex`, raw `agent_session: null`),
//    ambiguous Codex titles (duplicate live panes or duplicate index names), and stale shared-daemon
//    `agent_session` mismatches are all refused BEFORE claim/prompt (409, draft preserved).

import { describe, expect, it } from "vitest";
import type { HerdrAgent } from "../server/herdr.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import {
  getRouterSendStatus,
  resolveLiveHerdrPaneSession,
  sendRouterMessage,
  type RouterActionContext,
} from "../server/routerActions.ts";
import { listEligibleRouterDestinations } from "../shared/router.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";

function makeAgent(
  partial: Partial<AgentView> & Pick<AgentView, "id" | "key" | "source" | "kind" | "title">,
): AgentView {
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

function makeHerdrAgent(
  partial: Partial<HerdrAgent> & Pick<HerdrAgent, "pane_id" | "agent">,
): HerdrAgent {
  return {
    workspace_id: "w5",
    tab_id: "w5:t1",
    agent_status: "idle",
    focused: false,
    ...partial,
  };
}

describe("M2b unresolved herdr identity preflight & Codex title/thread resolution", () => {
  it("refuses linked Codex Main pane when snapshot sessionUnknown=true and live session is null (409 before claim/prompt, retains draft)", async () => {
    const reg = new Registry(":memory:");
    try {
      const ws = reg.createWorkstream("Codex Unknown Session WS", null);
      const codexMainUnknown = makeAgent({
        id: "ag-codex-main-unknown",
        key: "pane:w5:p1",
        source: "herdr",
        kind: "codex",
        title: "w5:p1",
        session: null,
        sessionUnknown: true,
        location: { kind: "herdr", paneId: "w5:p1" },
        herdr: {
          paneId: "w5:p1",
          workspaceId: "w5",
          tabId: "w5:t1",
          name: null,
          focused: false,
          agentSession: null,
        },
      });
      const wsView: WorkstreamView = {
        id: ws.id,
        name: ws.name,
        mainId: codexMainUnknown.id,
        threadIds: [codexMainUnknown.id],
        orchestratorId: null,
      };

      // Destination list must NOT expose a bogus session ID when sessionUnknown=true.
      const eligible = listEligibleRouterDestinations([codexMainUnknown], [wsView], []);
      expect(eligible).toHaveLength(1);
      expect(eligible[0]!.liveSessionId).toBeNull();

      let promptCalls = 0;
      const ctx: RouterActionContext = {
        registry: reg,
        agents: [codexMainUnknown],
        workstreams: [wsView],
        ideas: [],
        parentOf: new Map(),
        prompt: async () => {
          promptCalls++;
        },
        liveAgentKind: async () => "codex",
        liveAgentSession: async () => null,
        now: () => 1_700_200_000_000,
      };

      await expect(
        sendRouterMessage(ctx, {
          draftId: "draft-unknown-session-1",
          targetAgentId: codexMainUnknown.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: null,
          expectedPaneId: "w5:p1",
          text: "Must never type into an unidentified Codex pane",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });

      expect(promptCalls).toBe(0);
      // Draft was NOT claimed in router_sends, so the user retains the draft cleanly.
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-unknown-session-1")).toThrow(RegistryError);

      // Even if a stale/untrusted raw herdr.agentSession was present while sessionUnknown=true, still refuse!
      const codexUntrustedRaw: AgentView = {
        ...codexMainUnknown,
        herdr: { ...codexMainUnknown.herdr!, agentSession: "stale-shared-daemon-id" },
      };
      expect(listEligibleRouterDestinations([codexUntrustedRaw], [wsView], [])[0]!.liveSessionId).toBeNull();
      await expect(
        sendRouterMessage({ ...ctx, agents: [codexUntrustedRaw] }, {
          draftId: "draft-unknown-session-2",
          targetAgentId: codexUntrustedRaw.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedPaneId: "w5:p1",
          text: "Must also refuse when sessionUnknown=true with untrusted raw agentSession",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(promptCalls).toBe(0);
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-unknown-session-2")).toThrow(RegistryError);

      // Also refuse when sessionUnknown is omitted but both snapshot session and request expectedSessionId are null.
      const codexNoIds: AgentView = {
        ...codexMainUnknown,
        sessionUnknown: undefined,
      };
      await expect(
        sendRouterMessage({ ...ctx, agents: [codexNoIds], liveAgentSession: undefined }, {
          draftId: "draft-missing-both-ids",
          targetAgentId: codexNoIds.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: null,
          expectedPaneId: "w5:p1",
          text: "Missing both IDs must refuse before claim/prompt",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(promptCalls).toBe(0);
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-missing-both-ids")).toThrow(RegistryError);
    } finally {
      reg.close();
    }
  });

  it("resolves live Codex herdr pane via unique title/thread match when raw herdr agent_session is absent, and rejects changed/ambiguous/mismatched targets", async () => {
    const reg = new Registry(":memory:");
    try {
      const ws = reg.createWorkstream("Codex Title Match WS", null);
      const codexMain = makeAgent({
        id: "ag-codex-main",
        key: "codex:codex-thread-main",
        source: "herdr",
        kind: "codex",
        title: "Atlas Main | agent_manager",
        session: { product: "codex", id: "codex-thread-main" },
        sessionUnknown: false,
        location: { kind: "herdr", paneId: "w5:p1" },
        herdr: {
          paneId: "w5:p1",
          workspaceId: "w5",
          tabId: "w5:t1",
          name: null,
          terminalTitle: "Atlas Main | agent_manager",
          focused: false,
          agentSession: null, // Raw herdr agent_session is often absent for Codex panes!
        },
      });
      const wsView: WorkstreamView = {
        id: ws.id,
        name: ws.name,
        mainId: codexMain.id,
        threadIds: [codexMain.id],
        orchestratorId: null,
      };

      let codexNames = new Map<string, string>([
        ["codex-thread-main", "Atlas Main"],
        ["codex-thread-other", "Other Task"],
      ]);
      let freshHerdrAgents: HerdrAgent[] = [
        makeHerdrAgent({
          pane_id: "w5:p1",
          agent: "codex",
          terminal_title_stripped: "Atlas Main | agent_manager",
          agent_session: null,
        }),
      ];

      const seenPrompts: Array<{ paneId: string; text: string }> = [];
      const makeCtx = (): RouterActionContext => ({
        registry: reg,
        agents: [codexMain],
        workstreams: [wsView],
        ideas: [],
        parentOf: new Map(),
        prompt: async (paneId, text) => {
          seenPrompts.push({ paneId, text });
        },
        liveAgentKind: async (paneId) => freshHerdrAgents.find((a) => a.pane_id === paneId)?.agent ?? null,
        liveAgentSession: async (paneId) =>
          resolveLiveHerdrPaneSession(paneId, freshHerdrAgents, codexNames).sessionId,
        now: () => 1_700_200_100_000,
      });

      // 1. Unique Codex title/thread match succeeds even with raw agent_session=null!
      const ok = await sendRouterMessage(makeCtx(), {
        draftId: "draft-codex-title-ok",
        targetAgentId: codexMain.id,
        expectedWorkstreamId: ws.id,
        expectedIdeaId: null,
        expectedProvider: "herdr",
        expectedKind: "codex",
        expectedSessionId: "codex-thread-main",
        expectedPaneId: "w5:p1",
        text: "Delivered via unique Codex title/thread match",
        mode: "send",
        confirmed: true,
      });
      expect(ok.deliveryState).toBe("submitted");
      expect(seenPrompts).toEqual([{ paneId: "w5:p1", text: "Delivered via unique Codex title/thread match" }]);

      // 2. Post-snapshot same-kind slot reuse (pane now runs a different Codex thread title, raw agent_session=null) -> 409!
      freshHerdrAgents = [
        makeHerdrAgent({
          pane_id: "w5:p1",
          agent: "codex",
          terminal_title_stripped: "Other Task | agent_manager",
          agent_session: null,
        }),
      ];
      await expect(
        sendRouterMessage(makeCtx(), {
          draftId: "draft-codex-reused-slot",
          targetAgentId: codexMain.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-thread-main",
          expectedPaneId: "w5:p1",
          text: "Must not reach Other Task in reused Codex pane",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(seenPrompts).toHaveLength(1);
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-codex-reused-slot")).toThrow(RegistryError);

      // 3. Ambiguous fresh Codex panes (two live Codex panes share the title "Atlas Main") -> 409!
      freshHerdrAgents = [
        makeHerdrAgent({
          pane_id: "w5:p1",
          agent: "codex",
          terminal_title_stripped: "Atlas Main | agent_manager",
          agent_session: null,
        }),
        makeHerdrAgent({
          pane_id: "w5:p2",
          agent: "codex",
          terminal_title_stripped: "Atlas Main | other-repo",
          agent_session: null,
        }),
      ];
      const ambigPaneRes = resolveLiveHerdrPaneSession("w5:p1", freshHerdrAgents, codexNames);
      expect(ambigPaneRes.sessionId).toBeNull();
      expect(ambigPaneRes.reason).toMatch(/share title/i);
      await expect(
        sendRouterMessage(makeCtx(), {
          draftId: "draft-codex-ambig-panes",
          targetAgentId: codexMain.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-thread-main",
          expectedPaneId: "w5:p1",
          text: "Must refuse ambiguous live Codex panes",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(seenPrompts).toHaveLength(1);
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-codex-ambig-panes")).toThrow(RegistryError);

      // 4. Ambiguous session_index.jsonl (two Codex threads share title "Atlas Main") -> 409!
      freshHerdrAgents = [
        makeHerdrAgent({
          pane_id: "w5:p1",
          agent: "codex",
          terminal_title_stripped: "Atlas Main | agent_manager",
          agent_session: null,
        }),
      ];
      codexNames = new Map<string, string>([
        ["codex-thread-main", "Atlas Main"],
        ["codex-thread-dup", "Atlas Main"],
      ]);
      const ambigIndexRes = resolveLiveHerdrPaneSession("w5:p1", freshHerdrAgents, codexNames);
      expect(ambigIndexRes.sessionId).toBeNull();
      expect(ambigIndexRes.reason).toMatch(/share title/i);
      await expect(
        sendRouterMessage(makeCtx(), {
          draftId: "draft-codex-ambig-index",
          targetAgentId: codexMain.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-thread-main",
          expectedPaneId: "w5:p1",
          text: "Must refuse duplicate Codex thread names",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(seenPrompts).toHaveLength(1);
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-codex-ambig-index")).toThrow(RegistryError);

      // 5. Stale shared-daemon raw agent_session contradicted by pane title -> mismatch -> 409!
      codexNames = new Map<string, string>([["codex-thread-main", "Atlas Main"]]);
      freshHerdrAgents = [
        makeHerdrAgent({
          pane_id: "w5:p1",
          agent: "codex",
          terminal_title_stripped: "Unindexed New Thread | agent_manager",
          agent_session: { value: "codex-thread-main" },
        }),
      ];
      const mismatchRes = resolveLiveHerdrPaneSession("w5:p1", freshHerdrAgents, codexNames);
      expect(mismatchRes.sessionId).toBeNull();
      expect(mismatchRes.reason).toMatch(/does not match/i);
      await expect(
        sendRouterMessage(makeCtx(), {
          draftId: "draft-codex-mismatch",
          targetAgentId: codexMain.id,
          expectedWorkstreamId: ws.id,
          expectedIdeaId: null,
          expectedProvider: "herdr",
          expectedKind: "codex",
          expectedSessionId: "codex-thread-main",
          expectedPaneId: "w5:p1",
          text: "Must refuse stale shared-daemon agent_session mismatch",
          mode: "send",
          confirmed: true,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(seenPrompts).toHaveLength(1);
      expect(() => getRouterSendStatus(reg.getDatabase(), "draft-codex-mismatch")).toThrow(RegistryError);
    } finally {
      reg.close();
    }
  });
});
