import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeMigration, applyMigration } from "../scripts/identity-migrate.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import { herdrView } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("Registry.reconcile link transfer on pre-session replacement", () => {
  it("keeps workstreams.orchestrator_id on the live row when a pane:<id> Codex orchestrator matches an older ended row (w8:p1)", () => {
    const reg = new Registry(":memory:");
    const codexNames = new Map([["codex-thread-old", "Repo Orchestrator"]]);

    // Older ended row R for codex-thread-old on an earlier pane.
    const oldView = {
      ...herdrView("w8:p0", "codex", "codex-thread-old"),
      title: "Repo Orchestrator | agent_manager",
    };
    const oldRow = reg.reconcile([oldView], T0 - 10_000, true, { codexNames }).get(oldView.key)!;
    reg.reconcile([], T0 - 5_000, true, { codexNames });
    expect(reg.get(oldRow.id)?.ended_at).toBe(T0 - 5_000);

    // Pane w8:p1 boots before its Codex thread title resolves -> pane:w8:p1 row L.
    const bootView = { ...herdrView("w8:p1", "codex", null), title: "codex" };
    const rowsBoot = reg.reconcile([bootView], T0, true, { codexNames });
    const liveRow = rowsBoot.get(bootView.key)!;
    expect(liveRow.id).not.toBe(oldRow.id);
    expect(liveRow.agent_session).toBeNull();
    expect(liveRow.session_unknown).toBe(1);
    expect(finalizeKeys([bootView], rowsBoot).views[0]?.key).toBe("pane:w8:p1");

    // Workstream points orchestrator_id at L.
    const ws = reg.createWorkstream("Agent Manager", null, T0);
    reg.setOrchestrator(ws.id, liveRow.id);
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(liveRow.id);

    // Next scan: w8:p1 title matches codex-thread-old in session_index.jsonl -> Rule 1 revives R, ends L.
    const matchedView = {
      ...herdrView("w8:p1", "codex", null),
      title: "Repo Orchestrator | agent_manager",
    };
    const rowsMatched = reg.reconcile([matchedView], T0 + 1000, true, { codexNames });
    const resultRow = rowsMatched.get(matchedView.key)!;
    expect(resultRow.id).toBe(oldRow.id);
    expect(resultRow.ended_at).toBeNull();
    expect(resultRow.pane_id).toBe("w8:p1");
    expect(reg.get(liveRow.id)?.ended_at).toBe(T0 + 1000);

    // Workstream orchestrator_id must now point to the live row R, not the ended row L.
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(oldRow.id);
    expect(finalizeKeys([matchedView], rowsMatched).views[0]?.key).toBe("codex:codex-thread-old");
  });

  it("moves all references (main, orchestrator, thread, idea+label, tasks, seats, dispatch_workers, children, messages) on agy-cli Case C revive", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();

    // Older stopped agy-cli rows for each valid role: main/thread, orchestrator, seat, dispatched worker.
    const oldMain = herdrView("w8:p0", "agy", "agy-sess-main");
    const oldOrch = herdrView("w8:p1", "agy", "agy-sess-orch");
    const oldSeat = herdrView("w8:p6", "agy", "agy-sess-seat");
    const oldDisp = herdrView("w8:p7", "agy", "agy-sess-disp");
    const rRows = reg.reconcile([oldMain, oldOrch, oldSeat, oldDisp], T0 - 20_000, true);
    const rMainId = rRows.get(oldMain.key)!.id;
    const rOrchId = rRows.get(oldOrch.key)!.id;
    const rSeatId = rRows.get(oldSeat.key)!.id;
    const rDispId = rRows.get(oldDisp.key)!.id;
    reg.reconcile([], T0 - 10_000, true);

    // Peer agent for messages.
    const peer = herdrView("w8:p9", "claude", "peer-1");
    const peerId = reg.reconcile([peer], T0, true).get(peer.key)!.id;

    // Transient panes start without sessions.
    const tempMain = herdrView("w8:p2", "agy", null);
    const tempOrch = herdrView("w8:p4", "agy", null);
    const tempSeat = herdrView("w8:pA", "agy", null);
    const tempDisp = herdrView("w8:pB", "agy", null);
    const tRows = reg.reconcile([peer, tempMain, tempOrch, tempSeat, tempDisp], T0, true);
    const lMainId = tRows.get(tempMain.key)!.id;
    const lOrchId = tRows.get(tempOrch.key)!.id;
    const lSeatId = tRows.get(tempSeat.key)!.id;
    const lDispId = tRows.get(tempDisp.key)!.id;

    // Attach references honoring exclusive role invariants.
    const ws1 = reg.createWorkstream("WS1", lMainId, T0);
    reg.setOrchestrator(ws1.id, lOrchId);
    reg.rememberThreadTitles([{ id: lMainId, title: "Agy Thread" }]);

    const ideaMain = reg.addIdea(ws1.id, "Idea Main", "", "user", false, T0);
    reg.setAgentIdea(lMainId, ideaMain.id, "user", T0, null);
    reg.setTask(lMainId, "lead thread", "user", T0);
    reg.update(lMainId, { role: "executor", roleNote: "fast", parentId: peerId }, new Map(), undefined, T0);

    const ideaDisp = reg.addIdea(ws1.id, "Idea Disp", "", "user", false, T0);
    reg.setAgentIdea(lDispId, ideaDisp.id, lOrchId, T0, "builder-x");
    reg.markDispatched(lDispId, ws1.id, "builder-x", "implement task", T0);
    reg.setTask(lDispId, "build feature", lOrchId, T0);

    const { board } = reg.boards.ensureBoard(ws1.id, { now: T0 });
    const seat = reg.boards.addSeat(board.id, { name: "adv", label: "Advisor", roleText: "advise", kind: "agy" }, T0);
    db.prepare("update seats set agent_id = ?, pane_id = ? where id = ?").run(lSeatId, "w8:pA", seat.id);

    // Child of lMainId.
    const child = herdrView("w8:p3", "claude", "child-1");
    const childId = reg.reconcile([peer, tempMain, tempOrch, tempSeat, tempDisp, child], T0 + 100, true).get(child.key)!.id;
    reg.update(childId, { parentId: lMainId }, new Map(), undefined, T0 + 100);

    // Messages in and out.
    reg.logMessage({ from_agent_id: peerId, to_agent_id: lMainId, text: "in", sent_at: T0 + 200, via: "am", outcome: "submitted", error: null });
    reg.logMessage({ from_agent_id: lMainId, to_agent_id: peerId, text: "out", sent_at: T0 + 300, via: "am", outcome: "submitted", error: null });
    db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run(lMainId, "working", T0 + 400);

    // Case C: verified agy-cli revive of all 4 stopped rows.
    const revMain = herdrView("w8:p2", "agy", "agy-sess-main");
    const revOrch = herdrView("w8:p4", "agy", "agy-sess-orch");
    const revSeat = herdrView("w8:pA", "agy", "agy-sess-seat");
    const revDisp = herdrView("w8:pB", "agy", "agy-sess-disp");
    const rowsAfter = reg.reconcile([peer, revMain, revOrch, revSeat, revDisp, child], T0 + 1000, true, {
      verifyAgySession: () => "verified",
    });

    const finalMain = rowsAfter.get(revMain.key)!;
    expect(finalMain.id).toBe(rMainId);
    expect(finalMain.ended_at).toBeNull();
    expect(finalMain.role).toBe("executor");
    expect(finalMain.role_note).toBe("fast");
    expect(finalMain.parent_id).toBe(peerId);
    expect(reg.get(lMainId)?.ended_at).toBe(T0 + 1000);
    expect(rowsAfter.get(revOrch.key)?.id).toBe(rOrchId);
    expect(rowsAfter.get(revSeat.key)?.id).toBe(rSeatId);
    expect(rowsAfter.get(revDisp.key)?.id).toBe(rDispId);

    // Verify every single reference moved to the revived rows.
    expect(reg.getWorkstream(ws1.id)?.main_agent_id).toBe(rMainId);
    expect(reg.getWorkstream(ws1.id)?.orchestrator_id).toBe(rOrchId);
    expect(reg.workstreamOf(rMainId)).toBe(ws1.id);
    expect(reg.workstreamOf(lMainId)).toBeNull();
    expect(reg.threadRows().find((t) => t.id === rMainId)?.title).toBe("Agy Thread");

    expect(reg.agentIdeas().get(rMainId)).toBe(ideaMain.id);
    expect(reg.agentIdeas().get(rDispId)).toBe(ideaDisp.id);
    expect(reg.agentIdeas().has(lMainId)).toBe(false);
    expect(reg.agentIdeas().has(lDispId)).toBe(false);
    expect(reg.agentIdeaLabels().get(rDispId)).toBe("builder-x");

    expect(reg.latestTasks().get(rMainId)?.task).toBe("lead thread");
    expect(reg.latestTasks().get(rDispId)?.task).toBe("build feature");
    expect(reg.latestTasks().has(lMainId)).toBe(false);

    expect(reg.boards.getSeat(seat.id)?.agent_id).toBe(rSeatId);

    const dispatched = reg.dispatchedWorkers(ws1.id, true);
    expect(dispatched.map((d) => d.agent_id)).toEqual([rDispId]);
    expect(dispatched[0]?.closed_at).toBeNull();
    expect(dispatched[0]?.label).toBe("builder-x");

    expect(reg.get(childId)?.parent_id).toBe(rMainId);

    expect(reg.messagesTo(rMainId)).toHaveLength(1);
    expect(reg.messagesTo(lMainId)).toHaveLength(0);
    const outMsgs = db.prepare("select from_agent_id from messages where to_agent_id = ?").all(peerId) as { from_agent_id: string }[];
    expect(outMsgs.map((m) => m.from_agent_id)).toEqual([rMainId]);
    expect(reg.statusHistory(rMainId)).toHaveLength(1);
    expect(reg.statusHistory(lMainId)).toHaveLength(0);
  });

  it("collapses equivalent 1:1 links (same workstream thread, same idea + missing/matching label, same dispatch slot)", () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("WS", null, T0 - 10_000);
    const ideaT = reg.addIdea(ws.id, "Idea T", "", "user", false, T0 - 10_000);
    const ideaD = reg.addIdea(ws.id, "Idea D", "", "user", false, T0 - 10_000);

    // Pair 1: thread + same idea (R missing label, L provides label).
    const rThreadView = herdrView("w1:p0", "claude", "claude-dup-thread");
    const rDispView = herdrView("w1:p2", "claude", "claude-dup-disp");
    const rRows = reg.reconcile([rThreadView, rDispView], T0 - 10_000, true);
    const rThreadId = rRows.get(rThreadView.key)!.id;
    const rDispId = rRows.get(rDispView.key)!.id;

    reg.addThread(ws.id, rThreadId, T0 - 9_000);
    reg.setAgentIdea(rThreadId, ideaT.id, "user", T0 - 9_000, null);

    reg.setAgentIdea(rDispId, ideaD.id, "orch", T0 - 9_000, null);
    reg.markDispatched(rDispId, ws.id, null, "old task", T0 - 9_000);
    reg.closeDispatched(rDispId, T0 - 5_000);

    reg.reconcile([], T0 - 5_000, true);

    // Sessionless panes L1 and L2 acquire equivalent links on the same workstream / ideas.
    const lThreadView = herdrView("w1:p1", "claude", null);
    const lDispView = herdrView("w1:p3", "claude", null);
    const lRows = reg.reconcile([lThreadView, lDispView], T0, true);
    const lThreadId = lRows.get(lThreadView.key)!.id;
    const lDispId = lRows.get(lDispView.key)!.id;

    reg.addThread(ws.id, lThreadId, T0 + 10);
    reg.rememberThreadTitles([{ id: lThreadId, title: "Newest Title" }]);
    reg.setAgentIdea(lThreadId, ideaT.id, "orch", T0 + 10, "thread-lbl");

    reg.setAgentIdea(lDispId, ideaD.id, "orch", T0 + 10, "worker-lbl");
    reg.markDispatched(lDispId, ws.id, "worker-lbl", "new task", T0 + 10);

    const rows = reg.reconcile(
      [herdrView("w1:p1", "claude", "claude-dup-thread"), herdrView("w1:p3", "claude", "claude-dup-disp")],
      T0 + 100,
      true,
    );
    expect(rows.get("herdr:w1:p1")?.id).toBe(rThreadId);
    expect(rows.get("herdr:w1:p3")?.id).toBe(rDispId);
    expect(reg.get(lThreadId)?.ended_at).toBe(T0 + 100);
    expect(reg.get(lDispId)?.ended_at).toBe(T0 + 100);

    expect(reg.listWorkstreams()[0]!.thread_ids).toEqual([rThreadId]);
    expect(reg.threadRows().find((t) => t.id === rThreadId)?.title).toBe("Newest Title");
    expect(reg.agentIdeas().get(rThreadId)).toBe(ideaT.id);
    expect(reg.agentIdeaLabels().get(rThreadId)).toBe("thread-lbl");
    expect(reg.agentIdeas().get(rDispId)).toBe(ideaD.id);
    expect(reg.agentIdeaLabels().get(rDispId)).toBe("worker-lbl");

    const dw = reg.dispatchedWorkers(ws.id, true);
    expect(dw).toHaveLength(1);
    expect(dw[0]?.agent_id).toBe(rDispId);
    expect(dw[0]?.closed_at).toBeNull();
    expect(dw[0]?.task).toBe("new task");
  });

  it("defers adoption without losing links when L and R belong to different workstreams (thread + Main)", () => {
    const reg = new Registry(":memory:");

    const oldB = herdrView("w2:p0", "codex", "sess-ws-conflict");
    const rId = reg.reconcile([oldB], T0 - 10_000, true).get(oldB.key)!.id;
    const wsB = reg.createWorkstream("WS-B", rId, T0 - 10_000);
    reg.reconcile([], T0 - 5_000, true);

    // Live pane w2:p1 is L (sessionless) and is Main + thread of WS-A; unrelated w2:p9 also reconciles.
    const lView = herdrView("w2:p1", "codex", null);
    const otherView = herdrView("w2:p9", "claude", "unrelated-ok");
    const lId = reg.reconcile([lView, otherView], T0, true).get(lView.key)!.id;
    const wsA = reg.createWorkstream("WS-A", lId, T0);

    // w2:p1 resolves to sess-ws-conflict (R in WS-B) -> incompatible workstream_threads / main conflict!
    const matchedL = { ...herdrView("w2:p1", "codex", null), title: "Shared Codex" };
    const rows = reg.reconcile([matchedL, otherView], T0 + 100, true, {
      codexNames: new Map([["sess-ws-conflict", "Shared Codex"]]),
    });

    // Unrelated view still succeeded; L stayed live as pane:w2:p1 and R stayed stopped in WS-B.
    expect(rows.get(otherView.key)?.agent_session).toBe("unrelated-ok");
    expect(rows.get(matchedL.key)?.id).toBe(lId);
    expect(reg.get(lId)?.ended_at).toBeNull();
    expect(reg.get(lId)?.agent_session).toBeNull();
    expect(reg.get(rId)?.ended_at).toBe(T0 - 5_000);

    // Both workstreams keep their own member and Main intact!
    expect(reg.workstreamOf(lId)).toBe(wsA.id);
    expect(reg.getWorkstream(wsA.id)?.main_agent_id).toBe(lId);
    expect(reg.workstreamOf(rId)).toBe(wsB.id);
    expect(reg.getWorkstream(wsB.id)?.main_agent_id).toBe(rId);
  });

  it("defers adoption when L and R have different idea IDs or differing idea labels", () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("WS", null, T0 - 10_000);
    const idea1 = reg.addIdea(ws.id, "Idea 1", "", "user", false, T0 - 10_000);
    const idea2 = reg.addIdea(ws.id, "Idea 2", "", "user", false, T0 - 10_000);

    // 1. Different idea IDs. 2. Same idea ID, differing labels.
    const rInit = reg.reconcile(
      [herdrView("w3:p0", "claude", "s-diff-idea"), herdrView("w3:p1", "claude", "s-diff-lbl")],
      T0 - 10_000,
      true,
    );
    const rDiffIdea = rInit.get("herdr:w3:p0")!.id;
    const rDiffLabel = rInit.get("herdr:w3:p1")!.id;
    reg.setAgentIdea(rDiffIdea, idea1.id, "orch", T0 - 9_000, "same");
    reg.setAgentIdea(rDiffLabel, idea1.id, "orch", T0 - 9_000, "beta");

    reg.reconcile([], T0 - 5_000, true);

    const lDiffIdea = reg.reconcile([herdrView("w3:p2", "claude", null)], T0, true).get("herdr:w3:p2")!.id;
    reg.setAgentIdea(lDiffIdea, idea2.id, "orch", T0, "same");

    const lDiffLabel = reg.reconcile([herdrView("w3:p2", "claude", null), herdrView("w3:p3", "claude", null)], T0, true).get("herdr:w3:p3")!.id;
    reg.setAgentIdea(lDiffLabel, idea1.id, "orch", T0, "alpha");

    const rows = reg.reconcile(
      [herdrView("w3:p2", "claude", "s-diff-idea"), herdrView("w3:p3", "claude", "s-diff-lbl")],
      T0 + 100,
      true,
    );

    expect(rows.get("herdr:w3:p2")?.id).toBe(lDiffIdea);
    expect(rows.get("herdr:w3:p3")?.id).toBe(lDiffLabel);
    expect(reg.get(rDiffIdea)?.ended_at).toBe(T0 - 5_000);
    expect(reg.get(rDiffLabel)?.ended_at).toBe(T0 - 5_000);

    expect(reg.agentIdeas().get(lDiffIdea)).toBe(idea2.id);
    expect(reg.agentIdeas().get(rDiffIdea)).toBe(idea1.id);
    expect(reg.agentIdeaLabels().get(lDiffLabel)).toBe("alpha");
    expect(reg.agentIdeaLabels().get(rDiffLabel)).toBe("beta");
  });

  it("defers adoption on conflicting dispatch_workers (workstream, label, or active task) and exclusive role collisions", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();
    const ws1 = reg.createWorkstream("WS1", null, T0 - 10_000);
    const ws2 = reg.createWorkstream("WS2", null, T0 - 10_000);

    // Stopped R rows:
    // R1: closed dispatch in ws1 with label "builder-1"
    // R2: thread in ws1
    // R3: active board seat
    // R4: orchestrator of ws2
    const rRows = reg.reconcile(
      [
        herdrView("w4:p0", "agy", "s-disp-lbl"),
        herdrView("w4:p1", "agy", "s-orch-vs-thread"),
        herdrView("w4:p2", "agy", "s-seat-vs-disp"),
        herdrView("w4:p3", "agy", "s-orch-vs-orch"),
      ],
      T0 - 10_000,
      true,
    );
    const r1 = rRows.get("herdr:w4:p0")!.id;
    const r2 = rRows.get("herdr:w4:p1")!.id;
    const r3 = rRows.get("herdr:w4:p2")!.id;
    const r4 = rRows.get("herdr:w4:p3")!.id;

    reg.markDispatched(r1, ws1.id, "builder-1", "task-1", T0 - 9_000);
    reg.closeDispatched(r1, T0 - 6_000);
    reg.addThread(ws1.id, r2, T0 - 9_000);
    const { board } = reg.boards.ensureBoard(ws1.id, { now: T0 - 9_000 });
    const seat = reg.boards.addSeat(board.id, { name: "critic", label: "Critic", roleText: "r", kind: "agy", agentId: r3 }, T0 - 9_000);
    reg.setOrchestrator(ws2.id, r4);

    reg.reconcile([], T0 - 5_000, true);

    // Sessionless L rows with conflicting links:
    // L1: active dispatch in ws1 with differing label "builder-2"
    // L2: orchestrator of ws1 (conflicts with R2 thread in ws1)
    // L3: active dispatch in ws1 (conflicts with R3 active seat)
    // L4: orchestrator of ws1? Can't have two orchestrators on ws1, so test ws1 orch vs R4 ws2 orch using a fresh ws3
    const ws3 = reg.createWorkstream("WS3", null, T0);
    const lRows = reg.reconcile(
      [
        herdrView("w4:p4", "agy", null),
        herdrView("w4:p5", "agy", null),
        herdrView("w4:p6", "agy", null),
        herdrView("w4:p7", "agy", null),
      ],
      T0,
      true,
    );
    const l1 = lRows.get("herdr:w4:p4")!.id;
    const l2 = lRows.get("herdr:w4:p5")!.id;
    const l3 = lRows.get("herdr:w4:p6")!.id;
    const l4 = lRows.get("herdr:w4:p7")!.id;

    reg.markDispatched(l1, ws1.id, "builder-2", "task-2", T0);
    reg.setOrchestrator(ws1.id, l2);
    reg.markDispatched(l3, ws1.id, "builder-3", "task-3", T0);
    reg.setOrchestrator(ws3.id, l4);

    const rows = reg.reconcile(
      [
        herdrView("w4:p4", "agy", "s-disp-lbl"),
        herdrView("w4:p5", "agy", "s-orch-vs-thread"),
        herdrView("w4:p6", "agy", "s-seat-vs-disp"),
        herdrView("w4:p7", "agy", "s-orch-vs-orch"),
      ],
      T0 + 100,
      true,
      { verifyAgySession: () => "verified" },
    );

    // All 4 adoptions deferred; all L rows stay live and all R rows stay stopped with links intact.
    expect(rows.get("herdr:w4:p4")?.id).toBe(l1);
    expect(rows.get("herdr:w4:p5")?.id).toBe(l2);
    expect(rows.get("herdr:w4:p6")?.id).toBe(l3);
    expect(rows.get("herdr:w4:p7")?.id).toBe(l4);

    expect(reg.dispatchedWorkers(ws1.id, true).find((d) => d.agent_id === l1)?.label).toBe("builder-2");
    expect(reg.dispatchedWorkers(ws1.id, true).find((d) => d.agent_id === r1)?.label).toBe("builder-1");
    expect(reg.getWorkstream(ws1.id)?.orchestrator_id).toBe(l2);
    expect(reg.workstreamOf(r2)).toBe(ws1.id);
    expect(reg.boards.getSeat(seat.id)?.agent_id).toBe(r3);
    expect(reg.dispatchedWorkers(ws1.id, true).find((d) => d.agent_id === l3)?.closed_at).toBeNull();
    expect(reg.getWorkstream(ws3.id)?.orchestrator_id).toBe(l4);
    expect(reg.getWorkstream(ws2.id)?.orchestrator_id).toBe(r4);

    // Direct Registry.moveAgentLinks also refuses before writing anything when conflicts exist.
    reg.logMessage({ from_agent_id: null, to_agent_id: l1, text: "stay", sent_at: T0, via: "web", outcome: "submitted", error: null });
    expect(() => Registry.moveAgentLinks(db, l1, r1)).toThrow(RegistryError);
    expect(reg.messagesTo(l1)).toHaveLength(1);
    expect(reg.messagesTo(r1)).toHaveLength(0);

    // Cross-workstream dispatch membership & cross-workstream thread+idea also defer cleanly.
    const rCrossDisp = reg.reconcile([herdrView("w4:p8", "claude", "s-cross-disp")], T0 - 10_000, true).get("herdr:w4:p8")!.id;
    reg.markDispatched(rCrossDisp, ws2.id, "shared-lbl", "task-ws2", T0 - 9_000);
    reg.closeDispatched(rCrossDisp, T0 - 6_000);
    reg.reconcile([], T0 - 5_000, true);

    const lCrossDisp = reg.reconcile([herdrView("w4:p9", "claude", null)], T0, true).get("herdr:w4:p9")!.id;
    reg.markDispatched(lCrossDisp, ws1.id, "shared-lbl", "task-ws1", T0);
    const crossRows = reg.reconcile([herdrView("w4:p9", "claude", "s-cross-disp")], T0 + 100, true);
    expect(crossRows.get("herdr:w4:p9")?.id).toBe(lCrossDisp);
    expect(reg.dispatchedWorkers(ws1.id, true).some((d) => d.agent_id === lCrossDisp)).toBe(true);
    expect(reg.dispatchedWorkers(ws2.id, true).some((d) => d.agent_id === rCrossDisp)).toBe(true);
  });

  it("transfers links when L has session_unknown = 1 even with a non-null placeholder agent_session", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();

    const oldRow = reg.reconcile([herdrView("w3:p0", "codex", "real-codex-1")], T0 - 5000, true).get("herdr:w3:p0")!;
    reg.reconcile([], T0 - 1000, true);

    const lRow = reg.reconcile([herdrView("w3:p1", "codex", null)], T0, true).get("herdr:w3:p1")!;
    db.prepare("update agents set agent_session = 'stale-unverified', session_unknown = 1 where id = ?").run(lRow.id);

    const ws = reg.createWorkstream("Codex WS", null, T0);
    reg.setOrchestrator(ws.id, lRow.id);

    const matched = { ...herdrView("w3:p1", "codex", "real-codex-1"), title: "Codex Chat" };
    const rows = reg.reconcile([matched], T0 + 100, true, {
      codexNames: new Map([["real-codex-1", "Codex Chat"]]),
    });
    expect(rows.get(matched.key)?.id).toBe(oldRow.id);
    expect(reg.get(lRow.id)?.ended_at).toBe(T0 + 100);
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(oldRow.id);
  });

  it("never moves links when L had its own different known session (Rule 4)", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();

    // Stopped rows R (worker) and R_orch (orchestrator) with known sessions.
    const rView = herdrView("w5:p0", "agy", "session-R");
    const rOrchView = herdrView("w5:p8", "agy", "session-R-orch");
    const rRows = reg.reconcile([rView, rOrchView], T0 - 10_000, true);
    const rId = rRows.get(rView.key)!.id;
    const rOrchId = rRows.get(rOrchView.key)!.id;
    reg.reconcile([], T0 - 5_000, true);

    // Live rows L and L_orch with their OWN known sessions (session_unknown = 0).
    const lView = herdrView("w5:p1", "agy", "session-L");
    const lOrchView = herdrView("w5:p9", "agy", "session-L-orch");
    const lRows = reg.reconcile([lView, lOrchView], T0, true, { verifyAgySession: () => "verified" });
    const lId = lRows.get(lView.key)!.id;
    const lOrchId = lRows.get(lOrchView.key)!.id;
    expect(reg.get(lId)?.agent_session).toBe("session-L");
    expect(reg.get(lId)?.session_unknown).toBe(0);

    const ws = reg.createWorkstream("Rule4 WS", lId, T0);
    reg.setOrchestrator(ws.id, lOrchId);
    const idea = reg.addIdea(ws.id, "Idea L", "", "user", false, T0);
    reg.setAgentIdea(lId, idea.id, "user", T0, "lbl-L");
    reg.setTask(lId, "task-L", "user", T0);
    const childId = reg.reconcile([lView, lOrchView, herdrView("w5:p2", "claude", "child-L")], T0, true).get("herdr:w5:p2")!.id;
    reg.update(childId, { parentId: lId }, new Map(), undefined, T0);
    reg.logMessage({ from_agent_id: null, to_agent_id: lId, text: "msg-L", sent_at: T0, via: "web", outcome: "submitted", error: null });

    const { board } = reg.boards.ensureBoard(ws.id, { now: T0 });
    const lSeatView = herdrView("w5:p3", "agy", "session-L-seat");
    const rSeatView = herdrView("w5:p4", "agy", "session-R-seat");
    const rSeatId = reg.reconcile([rSeatView], T0 - 10_000, true).get(rSeatView.key)!.id;
    reg.reconcile([lView, lOrchView, lSeatView], T0, true, { verifyAgySession: () => "verified" });
    const lSeatId = reg.liveByPane("w5:p3")!.id;
    const seat = reg.boards.addSeat(board.id, { name: "seat1", label: "Seat 1", roleText: "r", kind: "agy", agentId: lSeatId }, T0);
    db.prepare("update agents set ended_at = ? where id = ?").run(T0 - 5_000, rSeatId);

    // User runs /resume session-R* -> Rule 4 ends L* and revives R* WITHOUT moving links.
    const switchView = herdrView("w5:p1", "agy", "session-R");
    const switchOrchView = herdrView("w5:p9", "agy", "session-R-orch");
    const switchSeatView = herdrView("w5:p3", "agy", "session-R-seat");
    const rowsAfter = reg.reconcile([switchView, switchOrchView, switchSeatView], T0 + 1000, true, {
      verifyAgySession: () => "verified",
    });
    expect(rowsAfter.get(switchView.key)?.id).toBe(rId);
    expect(rowsAfter.get(switchOrchView.key)?.id).toBe(rOrchId);
    expect(rowsAfter.get(switchSeatView.key)?.id).toBe(rSeatId);
    expect(reg.get(lId)?.ended_at).toBe(T0 + 1000);
    expect(reg.get(lOrchId)?.ended_at).toBe(T0 + 1000);
    expect(reg.get(lSeatId)?.ended_at).toBe(T0 + 1000);

    expect(reg.getWorkstream(ws.id)?.main_agent_id).toBe(lId);
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(lOrchId);
    expect(reg.workstreamOf(lId)).toBe(ws.id);
    expect(reg.workstreamOf(rId)).toBeNull();
    expect(reg.agentIdeas().get(lId)).toBe(idea.id);
    expect(reg.agentIdeas().has(rId)).toBe(false);
    expect(reg.latestTasks().get(lId)?.task).toBe("task-L");
    expect(reg.boards.getSeat(seat.id)?.agent_id).toBe(lSeatId);
    expect(reg.get(childId)?.parent_id).toBe(lId);
    expect(reg.messagesTo(lId)).toHaveLength(1);
    expect(reg.messagesTo(rId)).toHaveLength(0);
  });

  it("transfers links atomically inside the reconcile transaction and rolls back on failure", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();

    const oldRow = reg.reconcile([herdrView("w7:p0", "codex", "tx-codex")], T0 - 5000, true).get("herdr:w7:p0")!;
    reg.reconcile([], T0 - 1000, true);

    const tempRow = reg.reconcile([herdrView("w7:p1", "codex", null)], T0, true).get("herdr:w7:p1")!;
    const ws = reg.createWorkstream("TX WS", null, T0);
    reg.setOrchestrator(ws.id, tempRow.id);

    // Abort when ending tempRow, after moveAgentLinks has run inside the transaction.
    db.exec(`
      create trigger abort_end_temp before update of ended_at on agents
      when new.id = '${tempRow.id}' and new.ended_at is not null
      begin
        select raise(abort, 'simulated end failure');
      end;
    `);

    const matched = { ...herdrView("w7:p1", "codex", null), title: "TX Thread" };
    expect(() =>
      reg.reconcile([matched], T0 + 100, true, {
        codexNames: new Map([["tx-codex", "TX Thread"]]),
      }),
    ).toThrow(/simulated end failure/);

    // Entire transaction rolled back: orchestrator_id still points to live tempRow, oldRow stays ended.
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(tempRow.id);
    expect(reg.get(tempRow.id)?.ended_at).toBeNull();
    expect(reg.get(oldRow.id)?.ended_at).toBe(T0 - 1000);
  });

  it("transfers links from an initial unknown-kind pane row when its Codex thread resolves to an older ended row", () => {
    const reg = new Registry(":memory:");
    const codexNames = new Map([["codex-boot-1", "Boot Orch"]]);

    const oldRow = reg
      .reconcile([{ ...herdrView("w9:p0", "codex", "codex-boot-1"), title: "Boot Orch" }], T0 - 5000, true, { codexNames })
      .get("herdr:w9:p0")!;
    reg.reconcile([], T0 - 1000, true, { codexNames });

    // First scan sees pane with kind "unknown" (no real-kind live row exists yet).
    const unkRow = reg.reconcile([herdrView("w9:p1", "unknown", null)], T0, true, { codexNames }).get("herdr:w9:p1")!;
    const ws = reg.createWorkstream("Boot WS", null, T0);
    reg.setOrchestrator(ws.id, unkRow.id);

    // Next scan detects codex matching oldRow.
    const nextView = { ...herdrView("w9:p1", "codex", null), title: "Boot Orch | repo" };
    const rows = reg.reconcile([nextView], T0 + 100, true, { codexNames });
    expect(rows.get(nextView.key)?.id).toBe(oldRow.id);
    expect(reg.get(unkRow.id)?.ended_at).toBe(T0 + 100);
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(oldRow.id);
  });

  it("identity-migrate dry-run and apply agree on dispatch_workers conflicts, skipping the conflict while merging clean groups", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-migrate-dispatch-"));
    temps.push(dir);
    const dbPath = path.join(dir, "registry.db");

    const reg = new Registry(dbPath);
    const db = reg.getDatabase();
    const ws = reg.createWorkstream("WS", null, T0);

    const insAgent = db.prepare(
      `insert into agents (id, source, agent_session, pane_id, kind, product, session_unknown, role, role_note, parent_id, created_at, last_seen_at, ended_at)
       values (?, 'herdr', ?, ?, ?, null, 0, 'unassigned', '', null, ?, ?, ?)`,
    );

    // Conflicted group: two legacy rows (product=null -> derived agy-cli) with differing active dispatch_workers labels.
    insAgent.run("d-old", "sess-disp-conflict", "w1:p1", "agy", T0, T0 + 10, T0 + 20);
    insAgent.run("d-new", "sess-disp-conflict", "w1:p2", "agy", T0 + 30, T0 + 40, T0 + 50);
    reg.markDispatched("d-old", ws.id, "builder-1", "task-1", T0 + 5);
    reg.markDispatched("d-new", ws.id, "builder-2", "task-2", T0 + 35);
    reg.logMessage({ from_agent_id: null, to_agent_id: "d-new", text: "keep-on-d-new", sent_at: T0 + 36, via: "web", outcome: "submitted", error: null });

    // Clean group: two legacy rows with no conflicts, holding task + message on the duplicate.
    insAgent.run("c-old", "sess-clean", "w2:p1", "claude", T0, T0 + 10, T0 + 20);
    insAgent.run("c-new", "sess-clean", "w2:p2", "claude", T0 + 30, T0 + 40, null);
    reg.setTask("c-new", "clean task", "user", T0 + 35);
    reg.logMessage({ from_agent_id: null, to_agent_id: "c-new", text: "move-to-c-old", sent_at: T0 + 36, via: "web", outcome: "submitted", error: null });

    reg.close();

    const plan = analyzeMigration(dbPath);
    expect(plan.counts.duplicateGroups).toBe(2);
    expect(plan.counts.conflictedGroups).toBe(1);
    expect(plan.counts.mergeableGroups).toBe(1);
    const conflictPlanGroup = plan.groups.find((g) => g.agentSession === "sess-disp-conflict");
    expect(conflictPlanGroup?.conflicts.length).toBeGreaterThan(0);

    const res = applyMigration(dbPath);
    expect(res.applied).toBe(true);
    expect(res.skippedConflictedGroups).toBe(1);
    expect(res.mergedGroups).toBe(1);
    expect(res.mergedRows).toBe(1);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0]?.agentSession).toBe("sess-disp-conflict");

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const remainingIds = (verifyDb.prepare("select id from agents order by id").all() as { id: string }[]).map((r) => r.id);
      expect(remainingIds).toEqual(["c-old", "d-new", "d-old"]);

      // Conflicting dispatch_workers rows and links survived intact.
      const dispRows = verifyDb
        .prepare("select agent_id, label from dispatch_workers order by agent_id")
        .all() as { agent_id: string; label: string }[];
      expect(dispRows).toEqual([
        { agent_id: "d-new", label: "builder-2" },
        { agent_id: "d-old", label: "builder-1" },
      ]);
      expect(verifyDb.prepare("select to_agent_id from messages where text = 'keep-on-d-new'").get()).toEqual({
        to_agent_id: "d-new",
      });

      // Clean group merged onto c-old.
      expect(verifyDb.prepare("select to_agent_id from messages where text = 'move-to-c-old'").get()).toEqual({
        to_agent_id: "c-old",
      });
      expect(verifyDb.prepare("select agent_id, task from agent_tasks").get()).toEqual({
        agent_id: "c-old",
        task: "clean task",
      });
    } finally {
      verifyDb.close();
    }
  });
});
