import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import { herdrView } from "./helpers.ts";

const T0 = 1_800_000_000_000;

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

    // Older stopped agy-cli rows R1 (worker/main) and R2 (orchestrator).
    const oldAgy1 = herdrView("w8:p0", "agy", "agy-sess-1");
    const oldAgy2 = herdrView("w8:p8", "agy", "agy-sess-2");
    const rRows = reg.reconcile([oldAgy1, oldAgy2], T0 - 20_000, true);
    const rId = rRows.get(oldAgy1.key)!.id;
    const rOrchId = rRows.get(oldAgy2.key)!.id;
    reg.reconcile([], T0 - 10_000, true);

    // Peer agent for messages.
    const peer = herdrView("w8:p9", "claude", "peer-1");
    const peerId = reg.reconcile([peer], T0, true).get(peer.key)!.id;

    // Transient panes w8:p2 (L) and w8:p4 (L_orch) start without session.
    const tempAgy = herdrView("w8:p2", "agy", null);
    const tempOrch = herdrView("w8:p4", "agy", null);
    const tRows = reg.reconcile([peer, tempAgy, tempOrch], T0, true);
    const lId = tRows.get(tempAgy.key)!.id;
    const lOrchId = tRows.get(tempOrch.key)!.id;
    expect(lId).not.toBe(rId);
    expect(lOrchId).not.toBe(rOrchId);

    // Attach every reference type across L and L_orch.
    const ws1 = reg.createWorkstream("WS1", lId, T0);
    reg.setOrchestrator(ws1.id, lOrchId);
    reg.rememberThreadTitles([{ id: lId, title: "Agy Thread" }]);

    const idea = reg.addIdea(ws1.id, "Idea X", "", "user", false, T0);
    reg.setAgentIdea(lId, idea.id, "orch-1", T0, "builder-x");
    reg.setTask(lId, "build feature", "orch-1", T0);

    const { board } = reg.boards.ensureBoard(ws1.id, { now: T0 });
    const seat = reg.boards.addSeat(board.id, { name: "adv", label: "Advisor", roleText: "advise", kind: "agy" }, T0);
    db.prepare("update seats set agent_id = ?, pane_id = ? where id = ?").run(lId, "w8:p2", seat.id);

    reg.markDispatched(lId, ws1.id, "builder-x", "implement task", T0);
    reg.update(lId, { role: "executor", roleNote: "fast", parentId: peerId }, new Map(), undefined, T0);

    // Child of L.
    const child = herdrView("w8:p3", "claude", "child-1");
    const childId = reg.reconcile([peer, tempAgy, tempOrch, child], T0 + 100, true).get(child.key)!.id;
    reg.update(childId, { parentId: lId }, new Map(), undefined, T0 + 100);

    // Messages in and out.
    reg.logMessage({ from_agent_id: peerId, to_agent_id: lId, text: "in", sent_at: T0 + 200, via: "am", outcome: "submitted", error: null });
    reg.logMessage({ from_agent_id: lId, to_agent_id: peerId, text: "out", sent_at: T0 + 300, via: "am", outcome: "submitted", error: null });
    db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run(lId, "working", T0 + 400);

    // Case C: verified agy-cli revive of stopped R1 and R2 on w8:p2 and w8:p4.
    const revivedAgy = herdrView("w8:p2", "agy", "agy-sess-1");
    const revivedOrch = herdrView("w8:p4", "agy", "agy-sess-2");
    const rowsAfter = reg.reconcile([peer, revivedAgy, revivedOrch, child], T0 + 1000, true, {
      verifyAgySession: () => "verified",
    });
    const finalRow = rowsAfter.get(revivedAgy.key)!;
    expect(finalRow.id).toBe(rId);
    expect(finalRow.ended_at).toBeNull();
    expect(finalRow.role).toBe("executor");
    expect(finalRow.role_note).toBe("fast");
    expect(finalRow.parent_id).toBe(peerId);
    expect(reg.get(lId)?.ended_at).toBe(T0 + 1000);
    expect(rowsAfter.get(revivedOrch.key)?.id).toBe(rOrchId);
    expect(reg.get(lOrchId)?.ended_at).toBe(T0 + 1000);

    // Verify every single reference moved from L/L_orch to R/R_orch.
    expect(reg.getWorkstream(ws1.id)?.main_agent_id).toBe(rId);
    expect(reg.getWorkstream(ws1.id)?.orchestrator_id).toBe(rOrchId);
    expect(reg.workstreamOf(rId)).toBe(ws1.id);
    expect(reg.workstreamOf(lId)).toBeNull();
    expect(reg.threadRows().find((t) => t.id === rId)?.title).toBe("Agy Thread");

    expect(reg.agentIdeas().get(rId)).toBe(idea.id);
    expect(reg.agentIdeas().has(lId)).toBe(false);
    expect(reg.agentIdeaLabels().get(rId)).toBe("builder-x");

    expect(reg.latestTasks().get(rId)?.task).toBe("build feature");
    expect(reg.latestTasks().has(lId)).toBe(false);

    expect(reg.boards.getSeat(seat.id)?.agent_id).toBe(rId);

    const dispatched = reg.dispatchedWorkers(ws1.id, true);
    expect(dispatched.map((d) => d.agent_id)).toEqual([rId]);
    expect(dispatched[0]?.closed_at).toBeNull();
    expect(dispatched[0]?.label).toBe("builder-x");

    expect(reg.get(childId)?.parent_id).toBe(rId);

    expect(reg.messagesTo(rId)).toHaveLength(1);
    expect(reg.messagesTo(lId)).toHaveLength(0);
    const outMsgs = db.prepare("select from_agent_id from messages where to_agent_id = ?").all(peerId) as { from_agent_id: string }[];
    expect(outMsgs.map((m) => m.from_agent_id)).toEqual([rId]);
    expect(reg.statusHistory(rId)).toHaveLength(1);
    expect(reg.statusHistory(lId)).toHaveLength(0);
  });

  it("keeps one row when both L and R hold the same unique 1:1 link (thread, idea, dispatch_workers)", () => {
    const reg = new Registry(":memory:");

    const oldView = herdrView("w1:p0", "claude", "claude-dup-links");
    const rId = reg.reconcile([oldView], T0 - 10_000, true).get(oldView.key)!.id;
    const ws = reg.createWorkstream("WS", null, T0 - 10_000);
    const idea = reg.addIdea(ws.id, "Idea", "", "user", false, T0 - 10_000);
    reg.addThread(ws.id, rId, T0 - 9_000);
    reg.setAgentIdea(rId, idea.id, "orch", T0 - 9_000, null);
    reg.markDispatched(rId, ws.id, null, "old task", T0 - 9_000);
    reg.closeDispatched(rId, T0 - 5_000);

    reg.reconcile([], T0 - 5_000, true);

    // Pane w1:p1 starts sessionless as L and acquires overlapping unique links.
    const tempView = herdrView("w1:p1", "claude", null);
    const lId = reg.reconcile([tempView], T0, true).get(tempView.key)!.id;
    reg.addThread(ws.id, lId, T0 + 10);
    reg.rememberThreadTitles([{ id: lId, title: "Newest Title" }]);
    reg.setAgentIdea(lId, idea.id, "orch", T0 + 10, "worker-lbl");
    reg.markDispatched(lId, ws.id, "worker-lbl", "new task", T0 + 10);

    // Session resolves to R -> should merge without PK conflicts and keep one row each.
    const resolvedView = herdrView("w1:p1", "claude", "claude-dup-links");
    const rows = reg.reconcile([resolvedView], T0 + 100, true);
    expect(rows.get(resolvedView.key)?.id).toBe(rId);
    expect(reg.get(lId)?.ended_at).toBe(T0 + 100);

    const threads = reg.listWorkstreams()[0]!.thread_ids;
    expect(threads).toEqual([rId]);
    expect(reg.threadRows().find((t) => t.id === rId)?.title).toBe("Newest Title");

    expect(reg.agentIdeas().get(rId)).toBe(idea.id);
    expect(reg.agentIdeas().has(lId)).toBe(false);
    expect(reg.agentIdeaLabels().get(rId)).toBe("worker-lbl");

    // Active dispatch row on L replaces closed dispatch row on R.
    const dw = reg.dispatchedWorkers(ws.id, true);
    expect(dw).toHaveLength(1);
    expect(dw[0]?.agent_id).toBe(rId);
    expect(dw[0]?.closed_at).toBeNull();
    expect(dw[0]?.task).toBe("new task");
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
    reg.setAgentIdea(lId, idea.id, "orch", T0, "lbl-L");
    reg.setTask(lId, "task-L", "user", T0);
    const { board } = reg.boards.ensureBoard(ws.id, { now: T0 });
    const seat = reg.boards.addSeat(board.id, { name: "seat1", label: "Seat 1", roleText: "r", kind: "agy" }, T0);
    db.prepare("update seats set agent_id = ? where id = ?").run(lId, seat.id);
    reg.markDispatched(lId, ws.id, "lbl-L", "task-L", T0);
    const childId = reg.reconcile([lView, lOrchView, herdrView("w5:p2", "claude", "child-L")], T0, true).get("herdr:w5:p2")!.id;
    reg.update(childId, { parentId: lId }, new Map(), undefined, T0);
    reg.logMessage({ from_agent_id: null, to_agent_id: lId, text: "msg-L", sent_at: T0, via: "web", outcome: "submitted", error: null });

    // User runs /resume session-R in w5:p1 and session-R-orch in w5:p9 -> Rule 4 ends L/L_orch WITHOUT moving links.
    const switchView = herdrView("w5:p1", "agy", "session-R");
    const switchOrchView = herdrView("w5:p9", "agy", "session-R-orch");
    const rowsAfter = reg.reconcile([switchView, switchOrchView], T0 + 1000, true, {
      verifyAgySession: () => "verified",
    });
    expect(rowsAfter.get(switchView.key)?.id).toBe(rId);
    expect(rowsAfter.get(switchOrchView.key)?.id).toBe(rOrchId);
    expect(reg.get(lId)?.ended_at).toBe(T0 + 1000);
    expect(reg.get(lOrchId)?.ended_at).toBe(T0 + 1000);

    expect(reg.getWorkstream(ws.id)?.main_agent_id).toBe(lId);
    expect(reg.getWorkstream(ws.id)?.orchestrator_id).toBe(lOrchId);
    expect(reg.workstreamOf(lId)).toBe(ws.id);
    expect(reg.workstreamOf(rId)).toBeNull();
    expect(reg.agentIdeas().get(lId)).toBe(idea.id);
    expect(reg.agentIdeas().has(rId)).toBe(false);
    expect(reg.latestTasks().get(lId)?.task).toBe("task-L");
    expect(reg.boards.getSeat(seat.id)?.agent_id).toBe(lId);
    expect(reg.dispatchedWorkers(ws.id, true).map((d) => d.agent_id)).toEqual([lId]);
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
});
