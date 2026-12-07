import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyRegistry, Registry, type RegistryRow } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { subagentToView } from "../server/sources/claudeSubagents.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

function finalizeWithStopped(reg: Registry, raw: AgentView[], rows: Map<string, RegistryRow>, since: number) {
  const stoppedRows = reg.recentlyStoppedHerdr(since);
  const stopped = stoppedRows.map((r) => {
    const v = stoppedHerdrView(r);
    rows.set(v.key, r);
    return v;
  });
  const finalized = finalizeKeys([...raw, ...stopped], rows);
  const views = applyRegistry(finalized.views, finalized.rows);
  return { views, rows: finalized.rows };
}

describe("identity Step 2: D1 contract & Reconcile Rules 1-4", () => {
  it("serializes an inbox insert with a scan that has already read the pane row", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-reconcile-inbox-"));
    temps.push(dir);
    const file = path.join(dir, "registry.db");
    const reg = new Registry(file);
    const writer = new DatabaseSync(file);
    try {
      const pane = herdrView("w1:p1", "agy");
      const row = reg.reconcile([pane], T0, true).get(pane.key)!;
      const insert = writer.prepare("insert into messages(to_agent_id, text, sent_at, via, outcome) values (?, 'queued during scan', ?, 'web', 'queued')");
      const identified = herdrView("w1:p1", "agy", "session");
      const rows = reg.reconcile([identified], T0 + 1, true, {
        verifyAgySession: () => {
          // This callback runs between the pane lookup and the first registry write.
          expect(() => insert.run(row.id, T0 + 1)).toThrow(/database is locked/);
          return "verified";
        },
      });
      insert.run(row.id, T0 + 1);
      expect(rows.get(pane.key)?.id).toBe(row.id);
      expect(reg.inbox(row.id).map(m => m.text)).toEqual(["queued during scan"]);
    } finally {
      writer.close();
      reg.close();
    }
  });

  it("keeps herdrAgentToView, stoppedHerdrView, and Registry.reconcile keyed by input key (D1)", () => {
    const raw = herdrAgentToView({
      pane_id: "w1:p1",
      workspace_id: "w1",
      tab_id: "w1:t1",
      agent: "claude",
      agent_status: "idle",
      focused: false,
      agent_session: { value: "c-sess-1" },
    });
    expect(raw.key).toBe("herdr:w1:p1");

    const reg = new Registry(":memory:");
    const rows = reg.reconcile([raw], T0, true);
    expect(rows.has("herdr:w1:p1")).toBe(true);
    expect(rows.has("claude:c-sess-1")).toBe(false);

    const finalized = finalizeKeys([raw], rows);
    expect(finalized.views[0]?.key).toBe("claude:c-sess-1");
    expect(finalized.views[0]?.session).toEqual({ product: "claude", id: "c-sess-1" });
    expect(finalized.views[0]?.sessionUnknown).toBe(false);
    expect(finalized.rows.get("claude:c-sess-1")?.id).toBe(rows.get("herdr:w1:p1")?.id);

    reg.reconcile([], T0 + 10, true);
    const stoppedRow = reg.recentlyStoppedHerdr(0)[0]!;
    expect(stoppedHerdrView(stoppedRow).key).toBe(`herdr-stopped:${stoppedRow.id}`);
  });

  it("Rule 1: preserves agents.id and all links when a session moves panes", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();
    const p1 = herdrView("w1:p1", "claude", "claude-move-1");
    const parent = herdrView("w1:p0", "claude", "claude-parent");
    const rows1 = reg.reconcile([parent, p1], T0, true);
    const workerId = rows1.get(p1.key)!.id;
    const parentId = rows1.get(parent.key)!.id;

    // Attach workstream thread, idea + label, task, message, board seat, and declared parent.
    const ws = reg.createWorkstream("WS", parentId, T0);
    const idea = reg.addIdea(ws.id, "Idea A", "", "user", false, T0);
    reg.setAgentIdea(workerId, idea.id, "orch-1", T0, "reviewer");
    reg.setTask(workerId, "check diff", parentId, T0);
    reg.logMessage({ from_agent_id: parentId, to_agent_id: workerId, text: "hi", sent_at: T0, via: "am", outcome: "submitted", error: null });
    reg.update(workerId, { parentId }, new Map());
    const { board } = reg.boards.ensureBoard(ws.id, { now: T0 });
    const seat = reg.boards.addSeat(board.id, { name: "rev", label: "Reviewer", roleText: "review", kind: "claude" }, T0);
    db.prepare("update seats set agent_id = ?, pane_id = ? where id = ?").run(workerId, "w1:p1", seat.id);

    // Move to w2:p9.
    const p1Moved = herdrView("w2:p9", "claude", "claude-move-1");
    const rows2 = reg.reconcile([parent, p1Moved], T0 + 10, true);
    const movedRow = rows2.get(p1Moved.key)!;
    expect(movedRow.id).toBe(workerId);
    expect(movedRow.pane_id).toBe("w2:p9");
    expect(movedRow.ended_at).toBeNull();
    expect(reg.agentIdeas().get(workerId)).toBe(idea.id);
    expect(reg.agentIdeaLabels().get(workerId)).toBe("reviewer");
    expect(reg.latestTasks().get(workerId)?.task).toBe("check diff");
    expect(reg.messagesTo(workerId)).toHaveLength(1);
    expect(movedRow.parent_id).toBe(parentId);

    const { views } = finalizeWithStopped(reg, [parent, p1Moved], rows2, 0);
    reg.boards.reconcileSeatAgents(views, T0 + 10);
    expect(reg.boards.getSeat(seat.id)?.pane_id).toBe("w2:p9");
    expect(views.find((v) => v.id === workerId)?.key).toBe("claude:claude-move-1");
  });

  it("Q5: assigns temporary pane:<id> key and re-keys in place to product:session while keeping agents.id and links", () => {
    const reg = new Registry(":memory:");
    const tick1 = herdrView("w4:p2", "agy", null);
    const rows1 = reg.reconcile([tick1], T0, true);
    const row1 = rows1.get(tick1.key)!;
    expect(row1.agent_session).toBeNull();
    expect(row1.session_unknown).toBe(1);

    const ws = reg.createWorkstream("Research", row1.id, T0);
    const idea = reg.addIdea(ws.id, "Sub-idea", "", "user", false, T0);
    reg.setTask(row1.id, "booting", "user", T0);

    const fin1 = finalizeKeys([tick1], rows1);
    expect(fin1.views[0]?.key).toBe("pane:w4:p2");
    expect(fin1.views[0]?.session).toBeNull();
    expect(fin1.views[0]?.sessionUnknown).toBe(true);

    // Next scan reports the agy-cli session ID (D2 optimistic accept when store unverified).
    const tick2 = herdrView("w4:p2", "agy", "b6323ee2-0743-4513-b78e-b959dabb59ec");
    const rows2 = reg.reconcile([tick2], T0 + 10, true);
    const row2 = rows2.get(tick2.key)!;
    expect(row2.id).toBe(row1.id);
    expect(row2.agent_session).toBe("b6323ee2-0743-4513-b78e-b959dabb59ec");
    expect(row2.product).toBe("agy-cli");
    expect(row2.session_unknown).toBe(0);

    const fin2 = finalizeKeys([tick2], rows2);
    expect(fin2.views[0]?.key).toBe("agy-cli:b6323ee2-0743-4513-b78e-b959dabb59ec");
    expect(fin2.views[0]?.session).toEqual({ product: "agy-cli", id: "b6323ee2-0743-4513-b78e-b959dabb59ec" });
    expect(fin2.views[0]?.sessionUnknown).toBe(false);
    expect(reg.getWorkstream(ws.id)?.main_agent_id).toBe(row1.id);
    expect(reg.getIdea(idea.id)?.workstream_id).toBe(ws.id);
    expect(reg.latestTasks().get(row1.id)?.task).toBe("booting");
  });

  it("Rule 3 & Rule 4: retains session across temporary null, and ends old row on new session or kind change", () => {
    const reg = new Registry(":memory:");
    const a1 = herdrView("w1:p1", "claude", "c1");
    const r1 = reg.reconcile([a1], T0, true).get(a1.key)!;

    // Brief null session retains c1.
    const aNull = herdrView("w1:p1", "claude", null);
    const rowsNull = reg.reconcile([aNull], T0 + 5, true);
    expect(rowsNull.get(aNull.key)!.id).toBe(r1.id);
    expect(rowsNull.get(aNull.key)!.agent_session).toBe("c1");
    const finNull = finalizeKeys([aNull], rowsNull);
    expect(finNull.views[0]?.key).toBe("claude:c1");
    expect(finNull.views[0]?.sessionUnknown).toBe(false);

    // New session in same pane ends c1 and creates c2.
    const a2 = herdrView("w1:p1", "claude", "c2");
    const rows2 = reg.reconcile([a2], T0 + 10, true);
    const r2 = rows2.get(a2.key)!;
    expect(r2.id).not.toBe(r1.id);
    expect(reg.get(r1.id)?.ended_at).toBe(T0 + 10);

    // Different kind in same pane ends c2 and creates codex pane row.
    const aCodex = herdrView("w1:p1", "codex", null);
    const rows3 = reg.reconcile([aCodex], T0 + 20, true);
    const r3 = rows3.get(aCodex.key)!;
    expect(r3.id).not.toBe(r2.id);
    expect(reg.get(r2.id)?.ended_at).toBe(T0 + 20);
    expect(finalizeKeys([aCodex], rows3).views[0]?.key).toBe("pane:w1:p1");
  });

  it("D5: Codex uses Rule 1 with Pass 0 conflict fallback when two panes report the same thread", () => {
    const reg = new Registry(":memory:");
    // Two brand-new codex panes report the same session simultaneously: deterministic pane wins, second falls back.
    const p2 = herdrView("w1:p2", "codex", "shared-thread");
    const p1 = herdrView("w1:p1", "codex", "shared-thread");
    const rows1 = reg.reconcile([p2, p1], T0, true);
    const r1 = rows1.get(p1.key)!;
    const r2 = rows1.get(p2.key)!;
    expect(r1.agent_session).toBe("shared-thread");
    expect(r2.agent_session).toBeNull();
    expect(r2.session_unknown).toBe(1);

    const fin1 = finalizeKeys([p2, p1], rows1);
    const keys1 = new Set(fin1.views.map((v) => v.key));
    expect(keys1).toEqual(new Set(["codex:shared-thread", "pane:w1:p2"]));

    // Existing owner (w1:p1) retains ownership even if a brand-new w1:p0 reports the same session.
    const p0 = herdrView("w1:p0", "codex", "shared-thread");
    const rows2 = reg.reconcile([p0, p1], T0 + 10, true);
    expect(rows2.get(p1.key)!.id).toBe(r1.id);
    expect(rows2.get(p0.key)!.agent_session).toBeNull();
  });

  it("D4: sets ended_at on transient pane row when superseded by an older stopped session, never deleting rows", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();

    const old = herdrView("w8:p3", "agy", "older-conv-id");
    const oldRow = reg.reconcile([old], T0, true).get(old.key)!;
    reg.reconcile([], T0 + 10, true);
    expect(reg.get(oldRow.id)?.ended_at).toBe(T0 + 10);

    // Pane w8:pE starts without session (transient row).
    const tempView = herdrView("w8:pE", "agy", null);
    const tempRow = reg.reconcile([tempView], T0 + 20, true).get(tempView.key)!;
    expect(tempRow.agent_session).toBeNull();

    // Now w8:pE reports older-conv-id.
    const resumed = herdrView("w8:pE", "agy", "older-conv-id");
    const rows3 = reg.reconcile([resumed], T0 + 30, true);
    expect(rows3.get(resumed.key)!.id).toBe(oldRow.id);
    expect(reg.get(oldRow.id)?.ended_at).toBeNull();
    expect(reg.get(oldRow.id)?.pane_id).toBe("w8:pE");

    // Transient row was ended, NOT deleted.
    const tempAfter = reg.get(tempRow.id);
    expect(tempAfter).toBeDefined();
    expect(tempAfter?.ended_at).toBe(T0 + 30);
    const count = (db.prepare("select count(*) as n from agents").get() as { n: number }).n;
    expect(count).toBe(2);
  });

  it("D6: unknown-kind views never end or replace an existing live pane row", () => {
    const reg = new Registry(":memory:");
    const live = herdrView("w1:p1", "claude", "sess-live");
    const liveRow = reg.reconcile([live], T0, true).get(live.key)!;

    // Transient unknown-kind scan for w1:p1.
    const unk = herdrView("w1:p1", "unknown", null);
    const rowsUnk = reg.reconcile([unk], T0 + 10, true);
    const unkRow = rowsUnk.get(unk.key)!;
    expect(unkRow.id).not.toBe(liveRow.id);
    // Live row must remain un-ended and unmodified!
    const kept = reg.get(liveRow.id)!;
    expect(kept.ended_at).toBeNull();
    expect(kept.kind).toBe("claude");
    expect(kept.agent_session).toBe("sess-live");
    expect(finalizeKeys([unk], rowsUnk).views[0]?.key).toBe("pane:w1:p1");

    // Next scan restores claude:sess-live with same id; unknown row ends and stays hidden from stopped list.
    const rowsBack = reg.reconcile([live], T0 + 20, true);
    expect(rowsBack.get(live.key)!.id).toBe(liveRow.id);
    expect(reg.get(unkRow.id)?.ended_at).toBe(T0 + 20);
    expect(reg.recentlyStoppedHerdr(0)).toEqual([]);
  });

  it("Q6: keeps desktop-app rows separate from herdr CLI rows even with matching session IDs", () => {
    const reg = new Registry(":memory:");
    const claudeApp = view({
      key: "claude-app:local_abc",
      source: "claude-app",
      kind: "claude",
      app: { id: "local_abc", model: null, cliSessionId: "shared-c" },
    });
    const claudeCli = herdrView("w6:p1", "claude", "shared-c");
    const codexApp = view({
      key: "codex-app:shared-x",
      source: "codex-app",
      kind: "codex",
      app: { id: "shared-x", model: null },
    });
    const codexCli = herdrView("w6:p2", "codex", "shared-x");
    const agyApp = view({
      key: "agy-app:shared-a",
      source: "agy-app",
      kind: "agy",
      app: { id: "shared-a", model: null },
    });
    const agyCli = herdrView("w6:pK", "agy", "shared-a");

    const all = [claudeApp, claudeCli, codexApp, codexCli, agyApp, agyCli];
    const rows = reg.reconcile(all, T0, true);
    const ids = all.map((v) => rows.get(v.key)!.id);
    expect(new Set(ids).size).toBe(6);

    const fin = finalizeKeys(all, rows);
    expect(fin.views.map((v) => v.key)).toEqual([
      "claude-app:local_abc",
      "claude:shared-c",
      "codex-app:shared-x",
      "codex:shared-x",
      "agy-app:shared-a",
      "agy-cli:shared-a",
    ]);
  });

  it("remaps Claude subagent parentKey when herdr Claude parent finalizes or re-keys", () => {
    const reg = new Registry(":memory:");
    const parent = herdrView("w6:p1", "claude", "cli-s1");
    const child = subagentToView(parent, "cli-s1", "agent-1", { description: "helper" }, T0, T0);
    expect(child.parentKey).toBe("herdr:w6:p1");

    const rows = reg.reconcile([parent, child], T0, true);
    const finalized = finalizeKeys([parent, child], rows);
    const applied = applyRegistry(finalized.views, finalized.rows);
    expect(applied[0]?.key).toBe("claude:cli-s1");
    expect(applied[1]?.key).toBe("claude-subagent:cli-s1:agent-1");
    expect(applied[1]?.parentKey).toBe("claude:cli-s1");
  });

  it("handles pre-Step-2 registry databases without migration (null product, legacy duplicate stopped rows, unique keys)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-legacy-reg-"));
    temps.push(dir);
    const dbPath = path.join(dir, "registry.db");

    // Create a pre-Step-2 schema DB without `product` or `session_unknown` columns, with duplicate stopped agy rows.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table agents (
        id text primary key,
        source text not null,
        external_id text,
        agent_session text,
        pane_id text,
        kind text,
        role text not null default 'unassigned',
        role_note text not null default '',
        parent_id text references agents(id) on delete set null,
        created_at integer not null,
        last_seen_at integer not null,
        ended_at integer,
        title text,
        cwd text
      );
      create unique index agents_external on agents(source, external_id) where external_id is not null;
      create index agents_session on agents(source, agent_session);
      create index agents_pane on agents(source, pane_id) where ended_at is null;
    `);
    const ins = rawDb.prepare(
      `insert into agents (id, source, external_id, agent_session, pane_id, kind, role, role_note, parent_id, created_at, last_seen_at, ended_at, title, cwd)
       values (?, ?, ?, ?, ?, ?, 'unassigned', '', null, ?, ?, ?, ?, ?)`,
    );
    ins.run("old-1", "herdr", null, "dup-sess", "w8:p1", "agy", T0 - 200, T0 - 100, T0 - 50, "First", "/proj");
    ins.run("old-2", "herdr", null, "dup-sess", "w8:p2", "agy", T0 - 150, T0 - 80, T0 - 40, "Second", "/proj");
    ins.run("old-null", "herdr", null, null, "w8:p3", "codex", T0 - 120, T0 - 60, T0 - 30, "NoSess", "/proj");
    ins.run("old-live", "herdr", null, "live-claude", "w6:p1", "claude", T0 - 100, T0 - 10, null, "Live", "/proj");
    rawDb.close();

    // Opening with Registry succeeds without modifying existing rows and reconciles cleanly.
    const reg = new Registry(dbPath);
    const before = reg.get("old-1")!;
    expect(before.product).toBeNull();
    expect(before.session_unknown).toBe(0);

    // Live legacy row matches without creating duplicate; stopped legacy rows emit unique keys (D3).
    const liveView = herdrView("w6:p1", "claude", "live-claude");
    const rows = reg.reconcile([liveView], T0, true);
    expect(rows.get(liveView.key)!.id).toBe("old-live");
    expect(rows.get(liveView.key)!.product).toBe("claude");

    const { views } = finalizeWithStopped(reg, [liveView], rows, 0);
    const keys = views.map((v) => v.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain("claude:live-claude");
    expect(keys).toContain("agy-cli:dup-sess");
    expect(keys.some((k) => k === "herdr-stopped:old-1" || k === "herdr-stopped:old-2")).toBe(true);
    expect(keys).toContain("herdr-stopped:old-null");

    // Reviving dup-sess selects oldest (old-1) and safely handles old-2 still having null product (no UNIQUE error).
    const revived = herdrView("w8:p9", "agy", "dup-sess");
    const rowsRev = reg.reconcile([liveView, revived], T0 + 10, true);
    expect(rowsRev.get(revived.key)!.id).toBe("old-1");
    expect(rowsRev.get(revived.key)!.product).toBe("agy-cli");
    expect(reg.get("old-2")!.product).toBeNull();

    // Stopped dup-sess (old-2) must fall back to herdr-stopped:old-2 because live old-1 owns agy-cli:dup-sess (D3).
    const afterRev = finalizeWithStopped(reg, [liveView, revived], rowsRev, 0);
    expect(afterRev.views.find((v) => v.id === "old-1")?.key).toBe("agy-cli:dup-sess");
    expect(afterRev.views.find((v) => v.id === "old-2")?.key).toBe("herdr-stopped:old-2");
    reg.close();
  });
});
