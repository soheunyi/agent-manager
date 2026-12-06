import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Registry, RegistryError } from "../server/registry.ts";
import { handleTodoRoute } from "../server/todoRoutes.ts";
import { projectWorkstreamTodoSections, workstreamTodoOwnerOptions } from "../shared/todoTree.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";
import {
  createTodo,
  deleteTodo,
  listWorkstreamTodos,
  moveTodo,
  undoWorkstreamTodo,
  updateTodo,
} from "../web/src/api.ts";

const tempDirs: string[] = [];

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m1b-"));
  tempDirs.push(dir);
  return path.join(dir, "registry.db");
}

afterEach(() => {
  setRuntimeFixtureForTest(null);
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M1b single-owner TodoStore in registry.db", () => {
  it("adds only todos and workspace_undo tables and preserves existing rows across restart", () => {
    const file = tempDb();
    const reg1 = new Registry(file);
    const ws = reg1.createWorkstream("Alpha Stream", null);
    const idea = reg1.addIdea(ws.id, "Idea One", "desc", "user", false);
    const created = reg1.todos.createTodo(ws.id, {
      ownerId: idea.id,
      ownerKind: "idea",
      body: "Persist across restart",
    });
    expect(created.undoCount).toBe(1);

    const tables = (
      reg1.getDatabase().prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toContain("todos");
    expect(tables).toContain("workspace_undo");
    expect(tables).not.toContain("groups");
    expect(tables).not.toContain("transcript_messages");
    reg1.close();

    const reg2 = new Registry(file);
    expect(reg2.getWorkstream(ws.id)?.name).toBe("Alpha Stream");
    expect(reg2.getIdea(idea.id)?.name).toBe("Idea One");
    const loaded = reg2.todos.listWorkstreamTodos(ws.id);
    expect(loaded.todos).toHaveLength(1);
    expect(loaded.todos[0]!.body).toBe("Persist across restart");
    expect(loaded.undoCount).toBe(1);
    expect(loaded.undoHeadSeq).toBe(created.undoHeadSeq);
    expect(loaded.revision).toBe(created.revision);
    reg2.close();
  });

  it("binds todos by stable owner UUID across renames and projects indented hierarchy", () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Original WS", null);
    const parent = reg.addIdea(ws.id, "Parent Idea", "", "user", false);
    const child = reg.addIdea(parent.id, "Child Idea", "", "user", false);

    reg.todos.createTodo(ws.id, { ownerId: ws.id, ownerKind: "workstream", body: "Root item" });
    reg.todos.createTodo(ws.id, { ownerId: parent.id, ownerKind: "idea", body: "Parent item" });
    reg.todos.createTodo(ws.id, { ownerId: child.id, ownerKind: "idea", body: "Child item" });

    // Rename both workstream and ideas — UUID bindings stay intact.
    reg.updateWorkstream(ws.id, { name: "Renamed WS" });
    reg.updateIdea(parent.id, { name: "Renamed Parent" });
    reg.updateIdea(child.id, { name: "Renamed Child" });

    const state = reg.todos.listWorkstreamTodos(ws.id);
    expect(state.todos).toHaveLength(3);

    const wsView = { id: ws.id, name: "Renamed WS", mainId: null, threadIds: [], orchestratorId: null };
    const ideaViews = reg.listIdeas().map((i) => ({
      id: i.id,
      workstreamId: i.workstream_id,
      parentId: i.parent_id,
      name: i.name,
      description: i.description,
      status: i.status,
      pending: i.pending,
      latestFinding: null,
      rationale: i.rationale ?? null,
      pendingReason: i.pending_reason ?? null,
      proposedBy: i.proposed_by,
      proposedAt: i.proposed_at ?? null,
      hasPlan: false,
    }));

    const sections = projectWorkstreamTodoSections(wsView, ideaViews, state.todos);
    expect(sections.map((s) => [s.depth, s.label, s.todos.map((t) => t.body)])).toEqual([
      [0, "Renamed WS", ["Root item"]],
      [1, "Renamed Parent", ["Parent item"]],
      [2, "Renamed Child", ["Child item"]],
    ]);
    expect(workstreamTodoOwnerOptions(wsView, ideaViews)).toHaveLength(3);
    reg.close();
  });

  it("supports positional reordering, cross-owner moves within a workstream, and rejects cross-workstream moves", () => {
    const reg = new Registry(":memory:");
    const wsA = reg.createWorkstream("WS A", null);
    const wsB = reg.createWorkstream("WS B", null);
    const ideaA = reg.addIdea(wsA.id, "Idea A", "", "user", false);
    const ideaB = reg.addIdea(wsB.id, "Idea B", "", "user", false);

    const t1 = reg.todos.createTodo(wsA.id, { ownerId: ideaA.id, ownerKind: "idea", body: "First" });
    const t2 = reg.todos.createTodo(wsA.id, { ownerId: ideaA.id, ownerKind: "idea", body: "Second", expectedRevision: t1.revision });
    const t3 = reg.todos.createTodo(wsA.id, { ownerId: ideaA.id, ownerKind: "idea", body: "Third", expectedRevision: t2.revision });

    // Move Third before First
    const reordered = reg.todos.moveTodo(t3.todo.id, {
      ownerId: ideaA.id,
      ownerKind: "idea",
      neighborId: t1.todo.id,
      side: "before",
      expectedRevision: t3.revision,
    });
    expect(reordered.todos.map((t) => [t.body, t.position])).toEqual([
      ["Third", 1],
      ["First", 2],
      ["Second", 3],
    ]);

    // Move First to workstream root
    const moved = reg.todos.moveTodo(t1.todo.id, {
      ownerId: wsA.id,
      ownerKind: "workstream",
      expectedRevision: reordered.revision,
    });
    expect(moved.todos.find((t) => t.id === t1.todo.id)?.ownerKind).toBe("workstream");
    expect(moved.todos.find((t) => t.id === t1.todo.id)?.ownerId).toBe(wsA.id);

    // Reject moving a WS A todo onto a WS B idea
    expect(() =>
      reg.todos.moveTodo(t2.todo.id, {
        ownerId: ideaB.id,
        ownerKind: "idea",
        expectedRevision: moved.revision,
      }),
    ).toThrow(RegistryError);

    // Undo restores First back to Idea A at its previous position!
    const undone = reg.todos.undo(wsA.id, { expectedRevision: moved.revision, expectedUndoSeq: moved.undoHeadSeq });
    expect(undone.undone).toBe(true);
    expect(undone.todos.find((t) => t.id === t1.todo.id)?.ownerId).toBe(ideaA.id);
    expect(undone.todos.find((t) => t.id === t1.todo.id)?.position).toBe(2);
    reg.close();
  });

  it("enforces scoped 10-step undo with oldest eviction and workstream isolation", () => {
    const reg = new Registry(":memory:");
    const wsA = reg.createWorkstream("WS A", null);
    const wsB = reg.createWorkstream("WS B", null);

    reg.todos.createTodo(wsB.id, { ownerId: wsB.id, ownerKind: "workstream", body: "B task untouched" });

    let rev: string | undefined;
    for (let i = 1; i <= 12; i++) {
      const res = reg.todos.createTodo(wsA.id, {
        ownerId: wsA.id,
        ownerKind: "workstream",
        body: `Task ${i}`,
        expectedRevision: rev,
      });
      rev = res.revision;
    }

    const beforeUndo = reg.todos.listWorkstreamTodos(wsA.id);
    expect(beforeUndo.todos).toHaveLength(12);
    expect(beforeUndo.undoCount).toBe(10);

    // Undo all 10 retained steps — Tasks 3..12 are removed; Tasks 1 & 2 remain because their undo entries were evicted.
    let cur = beforeUndo;
    for (let i = 0; i < 10; i++) {
      cur = reg.todos.undo(wsA.id, { expectedRevision: cur.revision, expectedUndoSeq: cur.undoHeadSeq });
    }
    expect(cur.undoCount).toBe(0);
    expect(cur.todos.map((t) => t.body)).toEqual(["Task 1", "Task 2"]);

    // 11th undo rejects cleanly with 409
    expect(() => reg.todos.undo(wsA.id, { expectedRevision: cur.revision, expectedUndoSeq: cur.undoHeadSeq })).toThrow(/nothing to undo/i);

    // Workstream B was completely unaffected
    expect(reg.todos.listWorkstreamTodos(wsB.id).todos.map((t) => t.body)).toEqual(["B task untouched"]);
    reg.close();
  });

  it("rejects stale revisions and stale undo heads with 409 Conflict across tabs", () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Conflict WS", null);
    const init = reg.todos.createTodo(ws.id, { ownerId: ws.id, ownerKind: "workstream", body: "Initial" });
    const staleRev = init.revision;
    const staleUndoSeq = init.undoHeadSeq;

    // Tab 1 advances state
    const tab1 = reg.todos.updateTodo(init.todo.id, { completed: true, expectedRevision: staleRev });
    expect(tab1.revision).not.toBe(staleRev);

    // Tab 2 tries edit, move, delete, and undo with stale revision / stale undo seq -> all throw 409!
    for (const op of [
      () => reg.todos.updateTodo(init.todo.id, { body: "Stale edit", expectedRevision: staleRev }),
      () => reg.todos.moveTodo(init.todo.id, { ownerId: ws.id, ownerKind: "workstream", expectedRevision: staleRev }),
      () => reg.todos.deleteTodo(init.todo.id, { expectedRevision: staleRev }),
      () => reg.todos.undo(ws.id, { expectedRevision: staleRev, expectedUndoSeq: staleUndoSeq }),
      () => reg.todos.undo(ws.id, { expectedUndoSeq: staleUndoSeq }),
    ]) {
      try {
        op();
        expect.unreachable("Expected stale conflict 409");
      } catch (err) {
        expect(err).toBeInstanceOf(RegistryError);
        expect((err as RegistryError).status).toBe(409);
      }
    }

    // Even after Tab 1 undoes its toggle, revision advances monotonically (never collides with staleRev!)
    const afterUndo = reg.todos.undo(ws.id, { expectedRevision: tab1.revision, expectedUndoSeq: tab1.undoHeadSeq });
    expect(afterUndo.revision).not.toBe(staleRev);
    expect(afterUndo.revision).not.toBe(tab1.revision);
    reg.close();
  });

  it("atomically cleans up orphaned todos on idea deletion, pending-new rejection, and workstream deletion; undo never resurrects ideas or reverses approvals", () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Safety WS", null);
    const ownedIdea = reg.addIdea(ws.id, "Deletable Idea", "", "user", false);
    const proposedReject = reg.addIdea(ws.id, "Proposed Reject", "", "orch", true);
    const proposedAccept = reg.addIdea(ws.id, "Proposed Accept", "", "orch", true);

    const rootTodo = reg.todos.createTodo(ws.id, { ownerId: ws.id, ownerKind: "workstream", body: "Keep root todo" });
    const ideaTodo = reg.todos.createTodo(ws.id, { ownerId: ownedIdea.id, ownerKind: "idea", body: "Bound to deletable idea" });
    reg.todos.updateTodo(ideaTodo.todo.id, { completed: true, expectedRevision: ideaTodo.revision });
    reg.todos.createTodo(ws.id, { ownerId: proposedReject.id, ownerKind: "idea", body: "Bound to rejected proposal" });
    const acceptedTodo = reg.todos.createTodo(ws.id, { ownerId: proposedAccept.id, ownerKind: "idea", body: "Bound to accepted proposal" });

    // 1. Delete ownedIdea -> todos & dead undo steps vanish atomically.
    reg.deleteIdea(ownedIdea.id);
    expect(reg.getIdea(ownedIdea.id)).toBeUndefined();
    expect(reg.todos.listWorkstreamTodos(ws.id).todos.some((t) => t.ownerId === ownedIdea.id)).toBe(false);

    // 2. Reject pending-new proposal -> idea & its todo vanish atomically.
    expect(reg.resolveIdea(proposedReject.id, false, Date.now(), "new")).toBeNull();
    expect(reg.getIdea(proposedReject.id)).toBeUndefined();
    expect(reg.todos.listWorkstreamTodos(ws.id).todos.some((t) => t.ownerId === proposedReject.id)).toBe(false);

    // 3. Accept proposedAccept -> then undo the todo created on it -> idea stays accepted!
    const accepted = reg.resolveIdea(proposedAccept.id, true, Date.now(), "new");
    expect(accepted?.pending).toBeNull();
    const curState = reg.todos.listWorkstreamTodos(ws.id);
    const undone = reg.todos.undo(ws.id, { expectedRevision: curState.revision, expectedUndoSeq: curState.undoHeadSeq });
    expect(undone.todos.some((t) => t.id === acceptedTodo.todo.id)).toBe(false);
    // Hard invariant: idea approval was NOT reversed, and deleted/rejected ideas were NOT resurrected!
    expect(reg.getIdea(proposedAccept.id)?.pending).toBeNull();
    expect(reg.getIdea(ownedIdea.id)).toBeUndefined();
    expect(reg.getIdea(proposedReject.id)).toBeUndefined();

    // 4. Defense-in-depth: even if an undo entry references a deleted idea, undo skips it without resurrection.
    reg.getDatabase()
      .prepare("insert into workspace_undo (workstream_id, action, payload, created_at) values (?, 'delete', ?, ?)")
      .run(
        ws.id,
        JSON.stringify({
          restore: [
            {
              id: "ghost-todo",
              workstream_id: ws.id,
              owner_id: ownedIdea.id,
              owner_kind: "idea",
              body: "Ghost",
              completed: 0,
              position: 1,
              revision: 1,
              created_at: 1,
              updated_at: 1,
            },
          ],
          removeIds: [],
        }),
        Date.now(),
      );
    const beforeGhost = reg.todos.listWorkstreamTodos(ws.id);
    const ghostUndo = reg.todos.undo(ws.id, {
      expectedRevision: beforeGhost.revision,
      expectedUndoSeq: beforeGhost.undoHeadSeq,
    });
    expect(ghostUndo.undone).toBe(false);
    expect(ghostUndo.skippedOrphaned).toBe(1);
    expect(reg.getIdea(ownedIdea.id)).toBeUndefined();
    expect(ghostUndo.todos.some((t) => t.id === "ghost-todo")).toBe(false);
    expect(ghostUndo.todos.some((t) => t.id === rootTodo.todo.id)).toBe(true);

    // 5. Delete workstream -> all todos & workspace_undo rows for it are removed atomically.
    reg.deleteWorkstream(ws.id);
    const leftoverTodos = reg.getDatabase().prepare("select count(*) as n from todos where workstream_id = ?").get(ws.id) as { n: number };
    const leftoverUndo = reg.getDatabase().prepare("select count(*) as n from workspace_undo where workstream_id = ?").get(ws.id) as { n: number };
    expect(leftoverTodos.n).toBe(0);
    expect(leftoverUndo.n).toBe(0);
    reg.close();
  });

  it("rejects unguarded undo calls and identical stale undo retries without consuming stack entries or items", () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("Guarded Undo WS", null);
    reg.todos.createTodo(ws.id, { ownerId: ws.id, ownerKind: "workstream", body: "first" });
    const afterSecond = reg.todos.createTodo(ws.id, { ownerId: ws.id, ownerKind: "workstream", body: "second" });
    expect(afterSecond.todos.map((t) => t.body)).toEqual(["first", "second"]);
    expect(afterSecond.undoCount).toBe(2);

    // Missing or invalid preconditions must fail with 400 and leave both stack and items untouched.
    const invalidInputs: Array<Record<string, unknown> | undefined> = [
      undefined,
      {},
      { expectedRevision: "" },
      { expectedRevision: "   " },
      { expectedUndoSeq: null },
      { expectedUndoSeq: 0 },
      { expectedUndoSeq: -1 },
      { expectedUndoSeq: 1.5 },
      { expectedUndoSeq: "2" },
    ];
    for (const bad of invalidInputs) {
      try {
        reg.todos.undo(ws.id, bad as Parameters<typeof reg.todos.undo>[1]);
        expect.unreachable(`Expected 400 for invalid undo input: ${JSON.stringify(bad)}`);
      } catch (err) {
        expect(err).toBeInstanceOf(RegistryError);
        expect((err as RegistryError).status).toBe(400);
      }
      const unchanged = reg.todos.listWorkstreamTodos(ws.id);
      expect(unchanged.todos.map((t) => t.body)).toEqual(["first", "second"]);
      expect(unchanged.undoCount).toBe(2);
      expect(unchanged.undoHeadSeq).toBe(afterSecond.undoHeadSeq);
    }

    // Retrying the exact same expectedRevision payload must fail with 409 and NOT consume the next stack entry.
    const firstUndo = reg.todos.undo(ws.id, { expectedRevision: afterSecond.revision });
    expect(firstUndo.todos.map((t) => t.body)).toEqual(["first"]);
    expect(firstUndo.undoCount).toBe(1);
    try {
      reg.todos.undo(ws.id, { expectedRevision: afterSecond.revision });
      expect.unreachable("Expected 409 on stale expectedRevision retry");
    } catch (err) {
      expect(err).toBeInstanceOf(RegistryError);
      expect((err as RegistryError).status).toBe(409);
    }
    const afterRetry1 = reg.todos.listWorkstreamTodos(ws.id);
    expect(afterRetry1.todos.map((t) => t.body)).toEqual(["first"]);
    expect(afterRetry1.undoCount).toBe(1);
    expect(afterRetry1.undoHeadSeq).toBe(firstUndo.undoHeadSeq);

    // Same invariant when guarding with expectedUndoSeq alone.
    const afterThird = reg.todos.createTodo(ws.id, { ownerId: ws.id, ownerKind: "workstream", body: "third" });
    expect(afterThird.undoCount).toBe(2);
    const seqUndo = reg.todos.undo(ws.id, { expectedUndoSeq: afterThird.undoHeadSeq! });
    expect(seqUndo.todos.map((t) => t.body)).toEqual(["first"]);
    expect(seqUndo.undoCount).toBe(1);
    try {
      reg.todos.undo(ws.id, { expectedUndoSeq: afterThird.undoHeadSeq! });
      expect.unreachable("Expected 409 on stale expectedUndoSeq retry");
    } catch (err) {
      expect(err).toBeInstanceOf(RegistryError);
      expect((err as RegistryError).status).toBe(409);
    }
    const afterRetry2 = reg.todos.listWorkstreamTodos(ws.id);
    expect(afterRetry2.todos.map((t) => t.body)).toEqual(["first"]);
    expect(afterRetry2.undoCount).toBe(1);
    expect(afterRetry2.undoHeadSeq).toBe(seqUndo.undoHeadSeq);

    reg.close();
  });
});

describe("M1b HTTP routes & FixtureStore parity", () => {
  it("handles full CRUD, move, undo, 409 conflicts, and 415 validation over HTTP", async () => {
    const reg = new Registry(":memory:");
    const ws = reg.createWorkstream("HTTP WS", null);
    let refreshes = 0;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await handleTodoRoute(
        {
          store: reg.todos,
          refresh: async () => {
            refreshes++;
          },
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

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const get0 = await fetch(`${base}/api/workstreams/${ws.id}/todos`);
      expect(get0.status).toBe(200);
      const state0 = (await get0.json()) as { revision: string; todos: unknown[] };
      expect(state0.todos).toEqual([]);

      const badCt = await fetch(`${base}/api/workstreams/${ws.id}/todos`, { method: "POST", body: "{}" });
      expect(badCt.status).toBe(415);

      const post1 = await fetch(`${base}/api/workstreams/${ws.id}/todos`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ownerId: ws.id, ownerKind: "workstream", body: "HTTP Task 1", expectedRevision: state0.revision }),
      });
      expect(post1.status).toBe(201);
      const state1 = (await post1.json()) as { revision: string; undoHeadSeq: number; todo: { id: string } };
      expect(refreshes).toBe(1);

      const patchStale = await fetch(`${base}/api/todos/${state1.todo.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ completed: true, expectedRevision: state0.revision }),
      });
      expect(patchStale.status).toBe(409);

      const patchOk = await fetch(`${base}/api/todos/${state1.todo.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ completed: true, expectedRevision: state1.revision }),
      });
      expect(patchOk.status).toBe(200);
      const state2 = (await patchOk.json()) as { revision: string; undoHeadSeq: number };

      const undoMissing = await fetch(`${base}/api/workstreams/${ws.id}/todos/undo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(undoMissing.status).toBe(400);

      const undoOk = await fetch(`${base}/api/workstreams/${ws.id}/todos/undo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: state2.revision, expectedUndoSeq: state2.undoHeadSeq }),
      });
      expect(undoOk.status).toBe(200);
      const state3 = (await undoOk.json()) as { revision: string; undoCount: number; todos: { completed: boolean }[] };
      expect(state3.todos[0]!.completed).toBe(false);
      expect(state3.undoCount).toBe(1);

      // Identical stale retry must return 409 and preserve the remaining item and undo entry.
      const undoRetry = await fetch(`${base}/api/workstreams/${ws.id}/todos/undo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: state2.revision, expectedUndoSeq: state2.undoHeadSeq }),
      });
      expect(undoRetry.status).toBe(409);
      const afterRetry = (await (await fetch(`${base}/api/workstreams/${ws.id}/todos`)).json()) as {
        undoCount: number;
        todos: { id: string }[];
      };
      expect(afterRetry.undoCount).toBe(1);
      expect(afterRetry.todos).toHaveLength(1);

      const delOk = await fetch(`${base}/api/todos/${state1.todo.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: state3.revision }),
      });
      expect(delOk.status).toBe(200);
      const state4 = (await delOk.json()) as { todos: unknown[] };
      expect(state4.todos).toHaveLength(0);
    } finally {
      server.close();
      reg.close();
    }
  });

  it("matches server behavior in FixtureStore with zero live fetch calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const dataset = loadFixtureDataset("default")!;
    const store = new FixtureStore(dataset);
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const initial = await listWorkstreamTodos("ws-ordinary");
    expect(initial.todos.length).toBeGreaterThanOrEqual(4);

    const added = await createTodo("ws-ordinary", {
      ownerId: "idea-ord-inspector",
      ownerKind: "idea",
      body: "Fixture sticky-note item",
      expectedRevision: initial.revision,
    });
    expect(added.undoCount).toBe(1);

    const toggled = await updateTodo(added.todo.id, { completed: true, expectedRevision: added.revision });
    expect(toggled.todo.completed).toBe(true);

    // Stale conflict rejected
    await expect(
      updateTodo(added.todo.id, { completed: false, expectedRevision: initial.revision }),
    ).rejects.toThrow(/changed in another tab/i);

    // Move across owners then delete then undo
    const moved = await moveTodo(added.todo.id, {
      ownerId: "ws-ordinary",
      ownerKind: "workstream",
      expectedRevision: toggled.revision,
    });
    expect(moved.todos.find((t) => t.id === added.todo.id)?.ownerKind).toBe("workstream");

    const deleted = await deleteTodo(added.todo.id, { expectedRevision: moved.revision });
    expect(deleted.todos.some((t) => t.id === added.todo.id)).toBe(false);
    const undoCountBefore = deleted.undoCount;
    expect(undoCountBefore).toBeGreaterThanOrEqual(2);

    // Unguarded / invalid undo payloads rejected without touching stack or items.
    for (const bad of [{}, { expectedRevision: "" }, { expectedUndoSeq: null }, { expectedUndoSeq: 0 }]) {
      await expect(store.request("POST", "/api/workstreams/ws-ordinary/todos/undo", bad)).rejects.toThrow(
        /expectedRevision|expectedUndoSeq/i,
      );
      const still = await listWorkstreamTodos("ws-ordinary");
      expect(still.undoCount).toBe(undoCountBefore);
      expect(still.undoHeadSeq).toBe(deleted.undoHeadSeq);
      expect(still.todos.some((t) => t.id === added.todo.id)).toBe(false);
    }

    const restored = await undoWorkstreamTodo("ws-ordinary", {
      expectedRevision: deleted.revision,
      expectedUndoSeq: deleted.undoHeadSeq,
    });
    expect(restored.undone).toBe(true);
    expect(restored.undoCount).toBe(undoCountBefore - 1);
    expect(restored.todos.some((t) => t.id === added.todo.id)).toBe(true);

    // Identical stale retry rejected without consuming the next undo entry or mutating items.
    await expect(
      undoWorkstreamTodo("ws-ordinary", {
        expectedRevision: deleted.revision,
        expectedUndoSeq: deleted.undoHeadSeq,
      }),
    ).rejects.toThrow(/changed in another tab/i);
    const afterStaleRetry = await listWorkstreamTodos("ws-ordinary");
    expect(afterStaleRetry.undoCount).toBe(restored.undoCount);
    expect(afterStaleRetry.undoHeadSeq).toBe(restored.undoHeadSeq);
    expect(afterStaleRetry.todos.some((t) => t.id === added.todo.id)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
