import { describe, expect, it } from "vitest";
import { ideaAction, managerMessage, type ActionContext } from "../server/actions.ts";
import { BATCH_MS, batchEvents, healthReport, workerChanges, type Batch, type WorkerMemo } from "../server/health.ts";
import { openTarget } from "../server/open.ts";
import { Registry } from "../server/registry.ts";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, BoardSeatView, IdeaView, WorkstreamView } from "../shared/types.ts";
import { eligibleThreadCandidates, formatThreadOption } from "../web/src/threadCandidates.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

describe("user-linked herdr threads", () => {
  it("lists eligible live herdr claude/codex/agy agents with pane ID and kind in Set idea agent and Change Main", () => {
    const ws: WorkstreamView = { id: "W", name: "am", mainId: "M", threadIds: ["M"], orchestratorId: "O" };
    const main = { ...herdrView("w1:p1", "claude"), id: "M", title: "Main thread" };
    const orch = { ...herdrView("w1:p2", "claude"), id: "O", title: "Orch" };
    const liveCodex = { ...herdrView("w1:p3", "codex"), id: "C1", title: "Codex pane", lastActivityAt: 300 };
    const liveAgy = { ...herdrView("w1:p4", "agy"), id: "A1", title: "Agy pane", lastActivityAt: 200 };
    const liveClaude = { ...herdrView("w1:p5", "claude"), id: "L1", title: "Claude pane", lastActivityAt: 100 };
    const stoppedHerdr: AgentView = {
      ...view({ key: "herdr:w1:p6", source: "herdr", kind: "claude", id: "S1", title: "Stopped" }),
      status: "stopped",
      stopped: { paneId: "w1:p6", agentSession: "sess-1", stoppedAt: T0 },
    };
    const otherKind = { ...herdrView("w1:p7", "bash"), id: "B1", title: "Shell" };
    const seatAgent = { ...herdrView("w1:p8", "claude"), id: "SB1", title: "Advisor" };
    const ideaLinked = { ...herdrView("w1:p9", "codex"), id: "IL1", title: "Idea linked", ideaId: "I1" };
    const appThread = view({ key: "codex-app:app1", source: "codex-app", kind: "codex", id: "APP1", title: "Desktop", app: { id: "app1", model: null }, lastActivityAt: 50 });

    const seats: BoardSeatView[] = [
      {
        id: "seat1",
        boardId: "b1",
        workstreamId: "W",
        name: "skeptic",
        label: "Skeptic",
        roleText: "Finds holes",
        kind: "claude",
        model: null,
        paneId: "w1:p8",
        agentId: "SB1",
        position: 0,
        active: true,
        state: "idle",
        lastSeenMessageId: null,
        lastRepliedAt: null,
        createdAt: T0,
        updatedAt: T0,
      },
    ];

    const agents = [main, orch, liveCodex, liveAgy, liveClaude, stoppedHerdr, otherKind, seatAgent, ideaLinked, appThread];

    const forIdea = eligibleThreadCandidates("I2", null, ws, agents, seats);
    expect(forIdea.map((a) => a.id)).toEqual(["C1", "A1", "L1", "APP1", "IL1"]);
    expect(formatThreadOption(liveCodex)).toBe("Codex pane · codex · w1:p3");
    expect(formatThreadOption(appThread)).toBe("Desktop · codex");

    const forMain = eligibleThreadCandidates(null, "M", ws, agents, seats);
    expect(forMain.map((a) => a.id)).toEqual(["C1", "A1", "L1", "APP1"]);

    const recentApps = Array.from({ length: 70 }, (_, n) => ({
      ...appThread, id: `desktop-${n}`, lastActivityAt: 1000 + n,
    }));
    for (const node of [null, "I2"]) {
      const options = eligibleThreadCandidates(node, null, ws, [...recentApps, liveAgy]);
      expect(options).toHaveLength(61);
      expect(options).toContain(liveAgy);
    }
  });

  it("places user-linked herdr threads as main/idea, delivers managerMessage directly, resumes on Open, and refuses orchestrator assign", async () => {
    const reg = new Registry(":memory:");
    const main = herdrView("w1:p1", "claude", "sess-main");
    const ideaHerdr = herdrView("w1:p2", "codex", "sess-idea");
    const orch = herdrView("w1:p3", "claude", "sess-orch");
    const rows = reg.reconcile([main, ideaHerdr, orch], T0, true);
    const id = (v: AgentView) => rows.get(v.key)!.id;

    const wsRow = reg.createWorkstream("am", id(main), T0);
    reg.setOrchestrator(wsRow.id, id(orch));
    const idea = reg.addIdea(wsRow.id, "Idea 1", "", "user", false, T0);
    reg.setAgentIdea(id(ideaHerdr), idea.id, "user", T0);

    const agents = [main, ideaHerdr, orch].map((v) => ({
      ...v,
      id: id(v),
      ...(v === ideaHerdr ? { ideaId: idea.id } : {}),
    }));
    const ws: WorkstreamView = {
      id: wsRow.id,
      name: wsRow.name,
      mainId: id(main),
      threadIds: [id(main), id(ideaHerdr)],
      orchestratorId: id(orch),
    };
    const ideas: IdeaView[] = [
      {
        id: idea.id,
        workstreamId: ws.id,
        parentId: null,
        name: idea.name,
        description: "",
        status: "open",
        pending: null,
        latestFinding: null,
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      },
    ];

    const places = placeIndex(agents, [ws], ideas);
    expect(places.of(agents[0]!).kind).toBe("main");
    expect(places.of(agents[1]!).kind).toBe("idea");

    // Orchestrator assign refuses both main and idea herdr threads.
    const sent: string[] = [];
    const ctx: ActionContext = {
      registry: reg,
      agents,
      parentOf: new Map(),
      prompt: async (pane, text) => void sent.push(`${pane}: ${text}`),
      now: () => T0,
      workstreams: [ws],
    };
    expect(() => ideaAction(ctx, { actor: "w1:p3", op: "assign", agent: "w1:p1", idea: idea.id })).toThrow(/not a worker/);
    expect(() => ideaAction(ctx, { actor: "w1:p3", op: "assign", agent: "w1:p2", idea: idea.id })).toThrow(/not a worker/);

    // Direct herdr prompt delivery for managerMessage (used by alerts and Send to Main).
    const res = await managerMessage(ctx, agents[0]!, "[Agent Manager] alert");
    expect(res.outcome).toBe("submitted");
    expect(sent).toEqual(["w1:p1: [Agent Manager] alert"]);

    // Live Open focuses pane; stopped Open resumes session.
    expect(openTarget(agents[1]!, new Map(agents.map((a) => [a.key, a])))).toEqual({ kind: "herdr", paneId: "w1:p2" });
    const stoppedIdea: AgentView = {
      ...agents[1]!,
      herdr: undefined,
      status: "stopped",
      stopped: { paneId: "w1:p2", agentSession: "sess-idea", stoppedAt: T0 + 1000 },
    };
    expect(openTarget(stoppedIdea, new Map([[stoppedIdea.key, stoppedIdea]]))).toMatchObject({
      kind: "resume",
      agentKind: "codex",
      args: ["resume", "sess-idea"],
      session: "sess-idea",
      paneId: "w1:p2",
    });

    // Registry addThread refuses linking an orchestrator.
    expect(() => reg.addThread(ws.id, id(orch), T0)).toThrow(/orchestrator/);
  });

  it("excludes user-linked herdr threads from worker notices, batching, and worker revive, including after promotion", () => {
    const idea: IdeaView = {
      id: "I1",
      workstreamId: "W",
      parentId: null,
      name: "Idea 1",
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
    const orch = { ...herdrView("w1:p1", "claude"), id: "O", status: "idle" as const };
    const worker: AgentView = { ...herdrView("w1:p5", "codex", "sess-w"), id: "W1", ideaId: "I1", ideaLabel: "runner", status: "working" };
    const wsBefore: WorkstreamView = { id: "W", name: "am", mainId: null, threadIds: [], orchestratorId: "O" };

    // Tick 1 & 2: as a worker, W1 finishes a turn and sits in workerBatch.
    let memo = new Map<string, WorkerMemo>();
    let r = workerChanges(memo, [orch, worker], [wsBefore], [idea], 0, 0);
    memo = r.memo;
    let b: Batch = batchEvents(new Map(), r.events, 0, BATCH_MS).batch;

    const workerIdle: AgentView = { ...worker, status: "idle" };
    r = workerChanges(memo, [orch, workerIdle], [wsBefore], [idea], 1000, 0);
    memo = r.memo;
    const batched = batchEvents(b, r.events, 1000, BATCH_MS);
    b = batched.batch;
    expect(b.get("W")?.events.map((e) => e.ref)).toEqual(["w1:p5"]);

    // Promote W1 to an idea thread, and simulate its pane closing/stopping.
    const wsPromoted: WorkstreamView = { id: "W", name: "am", mainId: null, threadIds: ["W1"], orchestratorId: "O" };
    const promotedStopped: AgentView = {
      ...workerIdle,
      herdr: undefined,
      status: "stopped",
      stopped: { paneId: "w1:p5", agentSession: "sess-w", stoppedAt: 2000 },
    };

    // workerChanges emits no worker notice for W1 (either when stopped or if removed from snapshot).
    const rAfterStop = workerChanges(memo, [orch, promotedStopped], [wsPromoted], [idea], 2000, 0);
    expect(rAfterStop.events.size).toBe(0);
    const rAfterGone = workerChanges(memo, [orch], [wsPromoted], [idea], 2000, 0);
    expect(rAfterGone.events.size).toBe(0);

    // batchEvents prunes the pre-promotion pending notice when threadRefs includes w1:p5.
    const flushed = batchEvents(b, rAfterStop.events, 1000 + BATCH_MS, BATCH_MS, new Set(["w1:p5"]));
    expect(flushed.ready.size).toBe(0);
    expect(flushed.batch.size).toBe(0);

    // healthReport emits thread-stopped, and excludes W1 from workers / worker revive.
    const report = healthReport({
      ws: wsPromoted,
      agents: [orch, promotedStopped],
      workstreams: [wsPromoted],
      ideas: [idea],
      now: 2000,
      oldestQueued: new Map(),
      errors: [],
    });
    expect(report.workers).toEqual([]);
    expect(report.threads).toHaveLength(1);
    expect(report.threads[0]).toMatchObject({ ref: "herdr:w1:p5", place: "idea", status: "stopped" });
    expect(report.problems).toEqual([
      { kind: "thread-stopped", agent: "herdr:w1:p5", detail: "the thread stopped; queued messages wait until it is reopened" },
    ]);
  });
});
