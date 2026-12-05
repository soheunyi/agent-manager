import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRegistry, Registry, RegistryError } from "../server/registry.ts";
import { finalizeKeys, stoppedHerdrView } from "../server/snapshot.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("dispatch_workers registry contract", () => {
  it("creates dispatch_workers table with exact columns and supports markDispatched, dispatchedWorkers, closeDispatched", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-dispatch-reg-"));
    temps.push(dir);
    const dbPath = path.join(dir, "registry.db");

    const reg = new Registry(dbPath);
    const cols = reg
      .getDatabase()
      .prepare("pragma table_info(dispatch_workers)")
      .all() as Array<{ name: string; type: string; notnull: number; pk: number }>;
    expect(cols.map((c) => c.name)).toEqual([
      "agent_id",
      "workstream_id",
      "task",
      "label",
      "started_at",
      "last_task_at",
      "closed_at",
    ]);

    const main = view({ key: "claude-app:m", source: "claude-app", app: { id: "m", model: null } });
    const w1 = herdrView("w1:p1", "claude", "sess-w1");
    const w2 = herdrView("w1:p2", "codex", "sess-w2");
    const rows = reg.reconcile([main, w1, w2], T0, true);
    const mainId = rows.get(main.key)!.id;
    const w1Id = rows.get(w1.key)!.id;
    const w2Id = rows.get(w2.key)!.id;

    const ws1 = reg.createWorkstream("WS1", mainId, T0);
    const ws2 = reg.createWorkstream("WS2", null, T0);

    // Initial markDispatched inserts active row with started_at === last_task_at and closed_at === null.
    const r1 = reg.markDispatched(w1Id, ws1.id, "builder", "implement parser", T0 + 10);
    expect(r1).toEqual({
      agent_id: w1Id,
      workstream_id: ws1.id,
      task: "implement parser",
      label: "builder",
      started_at: T0 + 10,
      last_task_at: T0 + 10,
      closed_at: null,
    });

    // Warm follow-up preserves started_at while updating task, label, and last_task_at.
    const r1Updated = reg.markDispatched(w1Id, ws1.id, "builder-v2", "fix edge case", T0 + 50);
    expect(r1Updated).toEqual({
      agent_id: w1Id,
      workstream_id: ws1.id,
      task: "fix edge case",
      label: "builder-v2",
      started_at: T0 + 10,
      last_task_at: T0 + 50,
      closed_at: null,
    });

    reg.markDispatched(w2Id, ws2.id, null, null, T0 + 20);
    expect(reg.dispatchedWorkers().map((d) => d.agent_id)).toEqual([w1Id, w2Id]);
    expect(reg.dispatchedWorkers(ws1.id).map((d) => d.agent_id)).toEqual([w1Id]);
    expect(reg.dispatchedWorkers(ws2.id).map((d) => d.agent_id)).toEqual([w2Id]);

    // Closing excludes the worker from active dispatchedWorkers and is idempotent.
    reg.closeDispatched(w1Id, T0 + 100);
    reg.closeDispatched(w1Id, T0 + 200);
    expect(reg.dispatchedWorkers(ws1.id)).toEqual([]);
    expect(reg.dispatchedWorkers().map((d) => d.agent_id)).toEqual([w2Id]);
    const closedRow = reg.dispatchedWorkers(ws1.id, true)[0];
    expect(closedRow?.closed_at).toBe(T0 + 100);

    // Re-dispatching a closed worker clears closed_at and resets started_at.
    const reopened = reg.markDispatched(w1Id, ws1.id, "builder-v3", "retry task", T0 + 300);
    expect(reopened).toEqual({
      agent_id: w1Id,
      workstream_id: ws1.id,
      task: "retry task",
      label: "builder-v3",
      started_at: T0 + 300,
      last_task_at: T0 + 300,
      closed_at: null,
    });
    reg.close();

    // Persistence across Registry restart (and idempotent schema migration).
    const reg2 = new Registry(dbPath);
    expect(reg2.dispatchedWorkers(ws1.id)).toHaveLength(1);
    reg2.close();
  });

  it("applyRegistry projects AgentView.dispatch only for active dispatch rows (closed_at null)", () => {
    const reg = new Registry(":memory:");
    const main = view({ key: "claude-app:m", source: "claude-app", app: { id: "m", model: null } });
    const w1 = herdrView("w1:p1", "agy", "s-w1");
    const w2 = herdrView("w1:p2", "claude", "s-w2");
    const regular = herdrView("w1:p3", "claude", "s-reg");

    const rows1 = reg.reconcile([main, w1, w2, regular], T0, true);
    const mainId = rows1.get(main.key)!.id;
    const w1Id = rows1.get(w1.key)!.id;
    const w2Id = rows1.get(w2.key)!.id;
    const ws = reg.createWorkstream("Core", mainId, T0);

    // Works with standard 2-arg applyRegistry even when markDispatched is called after reconcile.
    reg.markDispatched(w1Id, ws.id, "impl", "step5", T0 + 5);
    reg.markDispatched(w2Id, ws.id, "review", null, T0 + 6);
    const fin1 = finalizeKeys([main, w1, w2, regular], rows1);
    const applied1 = applyRegistry(fin1.views, fin1.rows);

    expect(applied1.find((a) => a.id === w1Id)?.dispatch).toEqual({ by: "server", at: T0 + 5, task: "step5" });
    expect(applied1.find((a) => a.id === w2Id)?.dispatch).toEqual({ by: "server", at: T0 + 6 });
    expect(applied1.find((a) => a.id === w2Id)?.dispatch && "task" in applied1.find((a) => a.id === w2Id)!.dispatch!).toBe(false);
    expect(applied1.find((a) => a.id === mainId)?.dispatch).toBeUndefined();
    expect(applied1.find((a) => a.key === "claude:s-reg")?.dispatch).toBeUndefined();

    // Closing clears dispatch in subsequent applyRegistry (and explicit 3rd arg also works).
    reg.closeDispatched(w1Id, T0 + 20);
    const appliedAfterClose = applyRegistry(applied1, fin1.rows);
    expect(appliedAfterClose.find((a) => a.id === w1Id)?.dispatch).toBeUndefined();
    expect(appliedAfterClose.find((a) => a.id === w2Id)?.dispatch).toEqual({ by: "server", at: T0 + 6 });

    // Stopped active dispatch worker keeps dispatch provenance until closeDispatched runs.
    const rows2 = reg.reconcile([main, regular], T0 + 30, true);
    const stoppedRow = reg.recentlyStoppedHerdr(0).find((r) => r.id === w2Id)!;
    const stoppedView = stoppedHerdrView(stoppedRow);
    rows2.set(stoppedView.key, stoppedRow);
    const fin2 = finalizeKeys([main, regular, stoppedView], rows2);
    const applied2 = applyRegistry(fin2.views, fin2.rows);
    expect(applied2.find((a) => a.id === w2Id)?.dispatch).toEqual({ by: "server", at: T0 + 6 });
  });

  it("addThread rejects active dispatched workers with RegistryError 409 and exact message", () => {
    const reg = new Registry(":memory:");
    const main = view({ key: "claude-app:m", source: "claude-app", app: { id: "m", model: null } });
    const worker = herdrView("w1:p1", "agy", "s-work");
    const rows = reg.reconcile([main, worker], T0, true);
    const mainId = rows.get(main.key)!.id;
    const workerId = rows.get(worker.key)!.id;
    const ws = reg.createWorkstream("Core", mainId, T0);
    const idea = reg.addIdea(ws.id, "Idea 1", "", "user", false, T0);

    reg.markDispatched(workerId, ws.id, "impl", "do work", T0 + 1);

    let thrown: unknown;
    try {
      reg.addThread(ws.id, workerId, T0 + 2);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RegistryError);
    expect((thrown as RegistryError).status).toBe(409);
    expect((thrown as RegistryError).message).toBe("a dispatched worker cannot be Main or an idea's thread");

    // createWorkstream(mainAgentId) and user setAgentIdea (which calls addThread) also reject cleanly.
    expect(() => reg.createWorkstream("Other", workerId, T0 + 3)).toThrowError("a dispatched worker cannot be Main or an idea's thread");
    expect(() => reg.setAgentIdea(workerId, idea.id, "user", T0 + 4)).toThrowError("a dispatched worker cannot be Main or an idea's thread");

    // Orchestrator linking via by !== "user" remains allowed (and addThread succeeds only after closeDispatched).
    reg.setAgentIdea(workerId, idea.id, mainId, T0 + 5, "impl");
    reg.closeDispatched(workerId, T0 + 10);
    expect(() => reg.addThread(ws.id, workerId, T0 + 11)).not.toThrow();
  });
});
