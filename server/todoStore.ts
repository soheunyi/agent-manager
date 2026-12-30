// M1b single-authoritative store for sticky-note To-dos and scoped 10-step undo.
// Operates strictly on two additive tables in registry.db: `todos` and `workspace_undo`.
// Hard invariant: TodoStore never writes to `ideas` or `workstreams`, so undo can never
// resurrect a deleted/rejected idea or reverse an idea approval.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  TODO_OWNER_KINDS,
  TODO_UNDO_LIMIT,
  type TodoCreateRequest,
  type TodoDeleteRequest,
  type TodoMoveRequest,
  type TodoOwnerKind,
  type TodoPatchRequest,
  type TodoSummaryView,
  type TodoUndoRequest,
  type TodoUndoResult,
  type TodoView,
  type WorkstreamTodosView,
} from "../shared/types.ts";
import { RegistryError } from "./registryError.ts";

export const MAX_TODO_BODY = 500;

export interface TodoRow {
  id: string;
  workstream_id: string;
  owner_id: string;
  owner_kind: TodoOwnerKind;
  body: string;
  completed: number;
  position: number;
  revision: number;
  created_at: number;
  updated_at: number;
}

interface UndoRow {
  seq: number;
  workstream_id: string;
  action: string;
  payload: string;
  created_at: number;
}

interface UndoPayload {
  /** Exact rows to restore (upsert) when undoing an edit, move, or delete. */
  restore: TodoRow[];
  /** Todo IDs that were newly created by the action and should be deleted on undo. */
  removeIds: string[];
}

export function migrateTodoTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists todos (
      id            text primary key,
      workstream_id text not null,
      owner_id      text not null,
      owner_kind    text not null check (owner_kind in ('workstream', 'idea')),
      body          text not null,
      completed     integer not null default 0 check (completed in (0, 1)),
      position      integer not null default 0,
      revision      integer not null default 1,
      created_at    integer not null,
      updated_at    integer not null
    );
    create index if not exists todos_ws on todos(workstream_id, owner_id, completed, position);
    create index if not exists todos_owner on todos(owner_id, owner_kind);

    create table if not exists workspace_undo (
      seq           integer primary key autoincrement,
      workstream_id text not null,
      action        text not null,
      payload       text not null,
      created_at    integer not null
    );
    create index if not exists workspace_undo_ws on workspace_undo(workstream_id, seq);
  `);
}

/** Called inside Registry.deleteWorkstream's transaction. */
export function deleteWorkstreamTodos(db: DatabaseSync, workstreamId: string): void {
  db.prepare("delete from todos where workstream_id = ?").run(workstreamId);
  db.prepare("delete from workspace_undo where workstream_id = ?").run(workstreamId);
}

/**
 * Called inside Registry.deleteIdea's transaction (which also handles rejecting a pending-new idea).
 * Immediately removes all todos bound to that idea and prunes undo steps whose targets were exclusively that idea.
 */
export function deleteIdeaTodos(db: DatabaseSync, ideaId: string): void {
  const deletedTodoIds = new Set(
    (
      db
        .prepare("select id from todos where owner_id = ? and owner_kind = 'idea'")
        .all(ideaId) as { id: string }[]
    ).map((r) => r.id),
  );
  db.prepare("delete from todos where owner_id = ? and owner_kind = 'idea'").run(ideaId);

  // Prune any undo entries whose entire effect targeted only this deleted idea, so undo counts stay accurate.
  const undoRows = db
    .prepare("select seq, payload from workspace_undo order by seq asc")
    .all() as { seq: number; payload: string }[];
  for (const row of undoRows) {
    let parsed: UndoPayload;
    try {
      parsed = JSON.parse(row.payload) as UndoPayload;
    } catch {
      continue;
    }
    const restore = Array.isArray(parsed.restore) ? parsed.restore : [];
    const removeIds = Array.isArray(parsed.removeIds) ? parsed.removeIds : [];
    const survivingRestore = restore.filter((r) => !(r.owner_kind === "idea" && r.owner_id === ideaId));
    const survivingRemove = removeIds.filter((id) => !deletedTodoIds.has(id));
    if (survivingRestore.length === 0 && survivingRemove.length === 0) {
      db.prepare("delete from workspace_undo where seq = ?").run(row.seq);
    } else if (survivingRestore.length !== restore.length || survivingRemove.length !== removeIds.length) {
      db.prepare("update workspace_undo set payload = ? where seq = ?").run(
        JSON.stringify({ restore: survivingRestore, removeIds: survivingRemove }),
        row.seq,
      );
    }
  }
}

function toTodoView(row: TodoRow): TodoView {
  return {
    id: row.id,
    workstreamId: row.workstream_id,
    ownerId: row.owner_id,
    ownerKind: row.owner_kind,
    body: row.body,
    completed: row.completed !== 0,
    position: row.position,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateBody(body: unknown): string {
  const text = typeof body === "string" ? body.trim() : "";
  if (!text || text.length > MAX_TODO_BODY) {
    throw new RegistryError(400, `body must be 1 to ${MAX_TODO_BODY} characters`);
  }
  return text;
}

function validateOwnerKind(kind: unknown): TodoOwnerKind {
  if (!(TODO_OWNER_KINDS as readonly unknown[]).includes(kind)) {
    throw new RegistryError(400, "ownerKind must be 'workstream' or 'idea'");
  }
  return kind as TodoOwnerKind;
}

export class TodoStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private inTx<T>(fn: () => T): T {
    this.db.exec("begin immediate");
    try {
      const out = fn();
      this.db.exec("commit");
      return out;
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  private workstreamExists(workstreamId: string): boolean {
    return Boolean(this.db.prepare("select 1 from workstreams where id = ?").get(workstreamId));
  }

  private ownerExistsInWorkstream(workstreamId: string, ownerId: string, ownerKind: TodoOwnerKind): boolean {
    if (ownerKind === "workstream") {
      return ownerId === workstreamId && this.workstreamExists(workstreamId);
    }
    const row = this.db
      .prepare("select workstream_id from ideas where id = ?")
      .get(ownerId) as { workstream_id: string } | undefined;
    return Boolean(row && row.workstream_id === workstreamId);
  }

  private requireOwner(workstreamId: string, ownerId: unknown, ownerKind: unknown): { ownerId: string; ownerKind: TodoOwnerKind } {
    if (!this.workstreamExists(workstreamId)) throw new RegistryError(404, "unknown workstream");
    const kind = validateOwnerKind(ownerKind);
    if (typeof ownerId !== "string" || !ownerId) throw new RegistryError(400, "ownerId is required");
    if (!this.ownerExistsInWorkstream(workstreamId, ownerId, kind)) {
      throw new RegistryError(404, kind === "workstream" ? "owner workstream mismatch" : "unknown idea in this workstream");
    }
    return { ownerId, ownerKind: kind };
  }

  private liveTodoRows(workstreamId: string): TodoRow[] {
    // Filter defensively to live owners so an externally modified DB never leaks orphaned rows.
    return this.db
      .prepare(
        `select t.*
           from todos t
          where t.workstream_id = ?
            and (
              (t.owner_kind = 'workstream' and exists (select 1 from workstreams w where w.id = t.owner_id and w.id = t.workstream_id))
              or (t.owner_kind = 'idea' and exists (select 1 from ideas i where i.id = t.owner_id and i.workstream_id = t.workstream_id))
            )
          order by t.owner_kind asc, t.owner_id asc, t.completed asc, t.position asc, t.created_at asc, t.id asc`,
      )
      .all(workstreamId) as unknown as TodoRow[];
  }

  private undoStats(workstreamId: string): { undoHeadSeq: number | null; undoCount: number } {
    const row = this.db
      .prepare("select max(seq) as head, count(*) as n from workspace_undo where workstream_id = ?")
      .get(workstreamId) as { head: number | null; n: number };
    return { undoHeadSeq: row.head ?? null, undoCount: Number(row.n ?? 0) };
  }

  private computeRevision(workstreamId: string, rows: readonly TodoRow[], undoHeadSeq: number | null): string {
    const canonical = JSON.stringify({
      ws: workstreamId,
      head: undoHeadSeq,
      rows: rows.map((r) => [r.id, r.owner_kind, r.owner_id, r.completed, r.position, r.revision, r.body]),
    });
    return `v1:${crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16)}`;
  }

  private snapshotWorkstream(workstreamId: string): WorkstreamTodosView {
    const rows = this.liveTodoRows(workstreamId);
    const { undoHeadSeq, undoCount } = this.undoStats(workstreamId);
    const revision = this.computeRevision(workstreamId, rows, undoHeadSeq);
    return {
      workstreamId,
      revision,
      undoHeadSeq,
      undoCount,
      todos: rows.map(toTodoView),
    };
  }

  private assertFreshRevision(workstreamId: string, expectedRevision: unknown, require = true): void {
    if (
      expectedRevision === undefined ||
      expectedRevision === null ||
      (typeof expectedRevision === "string" && !expectedRevision.trim())
    ) {
      if (require) throw new RegistryError(400, "expectedRevision is required");
      return;
    }
    if (typeof expectedRevision !== "string") throw new RegistryError(400, "expectedRevision must be a string");
    const current = this.snapshotWorkstream(workstreamId).revision;
    if (current !== expectedRevision) {
      throw new RegistryError(409, "to-dos changed in another tab; reload and try again");
    }
  }

  private pushUndo(workstreamId: string, action: string, payload: UndoPayload, now: number): void {
    if (payload.restore.length === 0 && payload.removeIds.length === 0) return;
    this.db
      .prepare("insert into workspace_undo (workstream_id, action, payload, created_at) values (?, ?, ?, ?)")
      .run(workstreamId, action, JSON.stringify(payload), now);
    this.db
      .prepare(
        `delete from workspace_undo
          where workstream_id = ?
            and seq not in (
              select seq from workspace_undo
               where workstream_id = ?
               order by seq desc
               limit ?
            )`,
      )
      .run(workstreamId, workstreamId, TODO_UNDO_LIMIT);
  }

  listWorkstreamTodos(workstreamId: string): WorkstreamTodosView {
    if (!this.workstreamExists(workstreamId)) throw new RegistryError(404, "unknown workstream");
    return this.snapshotWorkstream(workstreamId);
  }

  workstreamSummaries(): Record<string, TodoSummaryView> {
    const wsIds = (this.db.prepare("select id from workstreams").all() as { id: string }[]).map((r) => r.id);
    const out: Record<string, TodoSummaryView> = {};
    for (const id of wsIds) {
      const view = this.snapshotWorkstream(id);
      const open = view.todos.filter((t) => !t.completed).length;
      out[id] = { open, total: view.todos.length, revision: view.revision };
    }
    return out;
  }

  createTodo(
    workstreamId: string,
    input: Partial<TodoCreateRequest>,
    now = Date.now(),
  ): WorkstreamTodosView & { todo: TodoView } {
    return this.inTx(() => {
      const { ownerId, ownerKind } = this.requireOwner(workstreamId, input.ownerId, input.ownerKind);
      this.assertFreshRevision(workstreamId, input.expectedRevision, false);
      const body = validateBody(input.body);
      const maxPos = this.db
        .prepare("select coalesce(max(position), 0) as p from todos where workstream_id = ? and owner_id = ? and owner_kind = ? and completed = 0")
        .get(workstreamId, ownerId, ownerKind) as { p: number };
      const id = crypto.randomUUID();
      const position = Number(maxPos.p) + 1;
      this.db
        .prepare(
          `insert into todos (id, workstream_id, owner_id, owner_kind, body, completed, position, revision, created_at, updated_at)
           values (?, ?, ?, ?, ?, 0, ?, 1, ?, ?)`,
        )
        .run(id, workstreamId, ownerId, ownerKind, body, position, now, now);
      this.pushUndo(workstreamId, "create", { restore: [], removeIds: [id] }, now);
      const state = this.snapshotWorkstream(workstreamId);
      const todo = state.todos.find((t) => t.id === id)!;
      return { ...state, todo };
    });
  }

  updateTodo(
    todoId: string,
    input: Partial<TodoPatchRequest>,
    now = Date.now(),
  ): WorkstreamTodosView & { todo: TodoView } {
    return this.inTx(() => {
      const existing = this.db.prepare("select * from todos where id = ?").get(todoId) as TodoRow | undefined;
      if (!existing || !this.ownerExistsInWorkstream(existing.workstream_id, existing.owner_id, existing.owner_kind)) {
        throw new RegistryError(404, "unknown to-do");
      }
      this.assertFreshRevision(existing.workstream_id, input.expectedRevision, true);

      const nextBody = input.body === undefined ? existing.body : validateBody(input.body);
      if (input.completed !== undefined && typeof input.completed !== "boolean") {
        throw new RegistryError(400, "completed must be a boolean");
      }
      const nextCompleted = input.completed === undefined ? existing.completed : input.completed ? 1 : 0;
      if (nextBody === existing.body && nextCompleted === existing.completed) {
        const state = this.snapshotWorkstream(existing.workstream_id);
        return { ...state, todo: toTodoView(existing) };
      }

      let nextPosition = existing.position;
      if (nextCompleted !== existing.completed) {
        const maxPos = this.db
          .prepare("select coalesce(max(position), 0) as p from todos where workstream_id = ? and owner_id = ? and owner_kind = ? and completed = ?")
          .get(existing.workstream_id, existing.owner_id, existing.owner_kind, nextCompleted) as { p: number };
        nextPosition = Number(maxPos.p) + 1;
      }

      this.db
        .prepare("update todos set body = ?, completed = ?, position = ?, revision = revision + 1, updated_at = ? where id = ?")
        .run(nextBody, nextCompleted, nextPosition, now, todoId);
      this.pushUndo(existing.workstream_id, "update", { restore: [existing], removeIds: [] }, now);
      const state = this.snapshotWorkstream(existing.workstream_id);
      const todo = state.todos.find((t) => t.id === todoId)!;
      return { ...state, todo };
    });
  }

  moveTodo(
    todoId: string,
    input: Partial<TodoMoveRequest>,
    now = Date.now(),
  ): WorkstreamTodosView {
    return this.inTx(() => {
      const existing = this.db.prepare("select * from todos where id = ?").get(todoId) as TodoRow | undefined;
      if (!existing || !this.ownerExistsInWorkstream(existing.workstream_id, existing.owner_id, existing.owner_kind)) {
        throw new RegistryError(404, "unknown to-do");
      }
      const wsId = existing.workstream_id;
      this.assertFreshRevision(wsId, input.expectedRevision, true);
      const { ownerId: targetOwnerId, ownerKind: targetOwnerKind } = this.requireOwner(wsId, input.ownerId, input.ownerKind);
      const side = input.side ?? "before";
      if (side !== "before" && side !== "after") throw new RegistryError(400, "side must be 'before' or 'after'");
      const neighborId = input.neighborId ?? null;
      if (neighborId === todoId) return this.snapshotWorkstream(wsId);

      const siblings = this.db
        .prepare(
          `select * from todos
            where workstream_id = ? and owner_id = ? and owner_kind = ? and completed = ?
            order by position asc, created_at asc, id asc`,
        )
        .all(wsId, targetOwnerId, targetOwnerKind, existing.completed) as unknown as TodoRow[];

      const ordered = siblings.filter((r) => r.id !== todoId);
      let insertAt = ordered.length;
      if (neighborId !== null) {
        const idx = ordered.findIndex((r) => r.id === neighborId);
        if (idx < 0) {
          throw new RegistryError(400, "neighbor to-do must belong to the target owner with the same completion state");
        }
        insertAt = side === "before" ? idx : idx + 1;
      }

      const movedRow: TodoRow = {
        ...existing,
        owner_id: targetOwnerId,
        owner_kind: targetOwnerKind,
      };
      ordered.splice(insertAt, 0, movedRow);

      const touchedBefore = new Map<string, TodoRow>();
      touchedBefore.set(existing.id, existing);

      // Re-index target owner positions 1..N
      for (let i = 0; i < ordered.length; i++) {
        const row = ordered[i]!;
        const newPos = i + 1;
        const orig = row.id === existing.id ? existing : row;
        if (orig.owner_id !== targetOwnerId || orig.owner_kind !== targetOwnerKind || orig.position !== newPos) {
          touchedBefore.set(orig.id, orig);
          this.db
            .prepare("update todos set owner_id = ?, owner_kind = ?, position = ?, revision = revision + 1, updated_at = ? where id = ?")
            .run(targetOwnerId, targetOwnerKind, newPos, now, orig.id);
        }
      }

      // If moved across owners, compact source owner positions 1..M cleanly as well.
      if (existing.owner_id !== targetOwnerId || existing.owner_kind !== targetOwnerKind) {
        const remaining = this.db
          .prepare(
            `select * from todos
              where workstream_id = ? and owner_id = ? and owner_kind = ? and completed = ?
              order by position asc, created_at asc, id asc`,
          )
          .all(wsId, existing.owner_id, existing.owner_kind, existing.completed) as unknown as TodoRow[];
        for (let i = 0; i < remaining.length; i++) {
          const row = remaining[i]!;
          const newPos = i + 1;
          if (row.position !== newPos) {
            touchedBefore.set(row.id, row);
            this.db
              .prepare("update todos set position = ?, revision = revision + 1, updated_at = ? where id = ?")
              .run(newPos, now, row.id);
          }
        }
      }

      this.pushUndo(wsId, "move", { restore: [...touchedBefore.values()], removeIds: [] }, now);
      return this.snapshotWorkstream(wsId);
    });
  }

  deleteTodo(todoId: string, input: Partial<TodoDeleteRequest>, now = Date.now()): WorkstreamTodosView {
    return this.inTx(() => {
      const existing = this.db.prepare("select * from todos where id = ?").get(todoId) as TodoRow | undefined;
      if (!existing || !this.ownerExistsInWorkstream(existing.workstream_id, existing.owner_id, existing.owner_kind)) {
        throw new RegistryError(404, "unknown to-do");
      }
      this.assertFreshRevision(existing.workstream_id, input.expectedRevision, true);
      this.db.prepare("delete from todos where id = ?").run(todoId);
      this.pushUndo(existing.workstream_id, "delete", { restore: [existing], removeIds: [] }, now);
      return this.snapshotWorkstream(existing.workstream_id);
    });
  }

  undo(workstreamId: string, input: Partial<TodoUndoRequest> = {}, now = Date.now()): TodoUndoResult {
    return this.inTx(() => {
      if (!this.workstreamExists(workstreamId)) throw new RegistryError(404, "unknown workstream");
      const raw = (input ?? {}) as { expectedRevision?: unknown; expectedUndoSeq?: unknown };
      const hasRevision = raw.expectedRevision !== undefined;
      if (hasRevision && (typeof raw.expectedRevision !== "string" || !raw.expectedRevision.trim())) {
        throw new RegistryError(400, "expectedRevision must be a non-empty string");
      }
      const hasSeqField = raw.expectedUndoSeq !== undefined;
      let hasValidUndoSeq = false;
      if (hasSeqField && raw.expectedUndoSeq !== null) {
        if (typeof raw.expectedUndoSeq !== "number" || !Number.isSafeInteger(raw.expectedUndoSeq) || raw.expectedUndoSeq <= 0) {
          throw new RegistryError(400, "expectedUndoSeq must be a positive integer");
        }
        hasValidUndoSeq = true;
      }
      if (!hasRevision && !hasValidUndoSeq) {
        throw new RegistryError(400, "undo requires expectedRevision or a positive integer expectedUndoSeq");
      }

      if (hasRevision) {
        this.assertFreshRevision(workstreamId, raw.expectedRevision, true);
      }
      const head = this.db
        .prepare("select * from workspace_undo where workstream_id = ? order by seq desc limit 1")
        .get(workstreamId) as UndoRow | undefined;
      if (hasSeqField) {
        const actualHead = head?.seq ?? null;
        if (actualHead !== raw.expectedUndoSeq) {
          throw new RegistryError(409, "undo stack changed in another tab; reload and try again");
        }
      }
      if (!head) {
        throw new RegistryError(409, "nothing to undo for this workstream");
      }

      this.db.prepare("delete from workspace_undo where seq = ?").run(head.seq);

      let parsed: UndoPayload;
      try {
        parsed = JSON.parse(head.payload) as UndoPayload;
      } catch {
        const state = this.snapshotWorkstream(workstreamId);
        return { ...state, undone: false, skippedOrphaned: 0, note: "Skipped corrupted undo entry." };
      }

      let applied = 0;
      let skippedOrphaned = 0;

      for (const id of parsed.removeIds ?? []) {
        const res = this.db.prepare("delete from todos where id = ? and workstream_id = ?").run(id, workstreamId);
        if (Number(res.changes) > 0) applied++;
      }

      for (const row of parsed.restore ?? []) {
        // Hard invariant: never resurrect a deleted/rejected idea or create an orphaned binding.
        if (row.workstream_id !== workstreamId || !this.ownerExistsInWorkstream(workstreamId, row.owner_id, row.owner_kind)) {
          skippedOrphaned++;
          continue;
        }
        const cur = this.db.prepare("select revision from todos where id = ?").get(row.id) as { revision: number } | undefined;
        // Always advance row.revision monotonically so workstream state revision never goes backwards.
        const nextRev = Math.max(row.revision, cur?.revision ?? 0) + 1;
        this.db
          .prepare(
            `insert into todos (id, workstream_id, owner_id, owner_kind, body, completed, position, revision, created_at, updated_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             on conflict(id) do update set
               owner_id = excluded.owner_id,
               owner_kind = excluded.owner_kind,
               body = excluded.body,
               completed = excluded.completed,
               position = excluded.position,
               revision = excluded.revision,
               updated_at = excluded.updated_at`,
          )
          .run(
            row.id,
            workstreamId,
            row.owner_id,
            row.owner_kind,
            row.body,
            row.completed ? 1 : 0,
            row.position,
            nextRev,
            row.created_at,
            now,
          );
        applied++;
      }

      const state = this.snapshotWorkstream(workstreamId);
      const note =
        skippedOrphaned > 0
          ? `Skipped ${skippedOrphaned} orphaned to-do item${skippedOrphaned === 1 ? "" : "s"} whose owning idea no longer exists.`
          : null;
      return { ...state, undone: applied > 0, skippedOrphaned, note };
    });
  }
}
