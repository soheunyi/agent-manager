// M1b Yellow Sticky-Note To-do Memo UI & All To-dos workspace view.
// Indentation is projected strictly from Agent Manager's canonical workstream/idea tree.
// Single writer: all mutations go through api.ts (which routes to server/todoRoutes.ts or FixtureStore).

import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  IdeaView,
  TodoOwnerKind,
  TodoView,
  WorkstreamTodosView,
  WorkstreamView,
} from "../../shared/types.ts";
import { projectWorkstreamTodoSections, workstreamTodoOwnerOptions } from "../../shared/todoTree.ts";
import {
  createTodo,
  deleteTodo,
  listWorkstreamTodos,
  moveTodo,
  undoWorkstreamTodo,
  updateTodo,
} from "./api.ts";

type Flash = (text: string, bad?: boolean) => void;

export interface TodoMemoProps {
  ws: WorkstreamView;
  ideas: IdeaView[];
  /** Optional focused owner (idea ID); omits other branches and indents descendants beneath it. */
  focusOwnerId?: string | null;
  /** Revision token from Snapshot.todoCounts[ws.id]?.revision for live cross-tab refresh. */
  externalRevision?: string | null;
  compact?: boolean;
  flash: Flash;
  onClose?: () => void;
}

export function TodoMemo({
  ws,
  ideas,
  focusOwnerId = null,
  externalRevision = null,
  compact = false,
  flash,
  onClose,
}: TodoMemoProps) {
  const [state, setState] = useState<WorkstreamTodosView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [dragTodoId, setDragTodoId] = useState<string | null>(null);

  const ownerOptions = useMemo(() => workstreamTodoOwnerOptions(ws, ideas), [ws, ideas]);
  const defaultTarget = useMemo(() => {
    if (focusOwnerId && ideas.some((i) => i.id === focusOwnerId && i.workstreamId === ws.id)) {
      return `idea:${focusOwnerId}`;
    }
    return `workstream:${ws.id}`;
  }, [focusOwnerId, ideas, ws.id]);
  const [selectedOwnerKey, setSelectedOwnerKey] = useState<string>(defaultTarget);

  useEffect(() => {
    setSelectedOwnerKey(defaultTarget);
  }, [defaultTarget]);

  const reload = useCallback(async () => {
    try {
      const next = await listWorkstreamTodos(ws.id);
      setState(next);
      setConflict(null);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoading(false);
    }
  }, [ws.id, flash]);

  useEffect(() => {
    void reload();
  }, [reload, externalRevision]);

  const sections = useMemo(
    () => projectWorkstreamTodoSections(ws, ideas, state?.todos ?? [], { focusOwnerId }),
    [ws, ideas, state?.todos, focusOwnerId],
  );

  const visibleTotals = useMemo(() => {
    let open = 0;
    let total = 0;
    for (const sec of sections) {
      for (const t of sec.todos) {
        total++;
        if (!t.completed) open++;
      }
    }
    return { open, total };
  }, [sections]);

  const runMutation = async (fn: () => Promise<WorkstreamTodosView>, okMsg?: string): Promise<boolean> => {
    setBusy(true);
    try {
      const next = await fn();
      setState(next);
      setConflict(null);
      if (okMsg) flash(okMsg);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/changed in another tab|conflict|reload/i.test(msg)) {
        setConflict(msg);
      } else {
        flash(msg, true);
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const parseOwnerKey = (key: string): { ownerId: string; ownerKind: TodoOwnerKind } => {
    if (key.startsWith("idea:")) return { ownerKind: "idea", ownerId: key.slice("idea:".length) };
    return { ownerKind: "workstream", ownerId: ws.id };
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draftBody.trim();
    if (!text || !state || busy) return;
    const { ownerId, ownerKind } = parseOwnerKey(selectedOwnerKey);
    const ok = await runMutation(
      () =>
        createTodo(ws.id, {
          ownerId,
          ownerKind,
          body: text,
          expectedRevision: state.revision,
        }),
      "Added to-do",
    );
    if (ok) setDraftBody("");
  };

  const handleToggle = (todo: TodoView) => {
    if (!state || busy) return;
    void runMutation(() =>
      updateTodo(todo.id, {
        completed: !todo.completed,
        expectedRevision: state.revision,
      }),
    );
  };

  const handleDelete = (todo: TodoView) => {
    if (!state || busy) return;
    void runMutation(
      () => deleteTodo(todo.id, { expectedRevision: state.revision }),
      "Removed to-do (Undo available)",
    );
  };

  const handleReorder = (todo: TodoView, list: TodoView[], dir: -1 | 1) => {
    if (!state || busy) return;
    const sameGroup = list.filter((t) => t.completed === todo.completed);
    const idx = sameGroup.findIndex((t) => t.id === todo.id);
    const neighbor = sameGroup[idx + dir];
    if (!neighbor) return;
    void runMutation(() =>
      moveTodo(todo.id, {
        ownerId: todo.ownerId,
        ownerKind: todo.ownerKind,
        neighborId: neighbor.id,
        side: dir < 0 ? "before" : "after",
        expectedRevision: state.revision,
      }),
    );
  };

  const handleMoveToOwner = (todo: TodoView, ownerKey: string) => {
    if (!state || busy) return;
    const { ownerId, ownerKind } = parseOwnerKey(ownerKey);
    if (ownerId === todo.ownerId && ownerKind === todo.ownerKind) return;
    void runMutation(
      () =>
        moveTodo(todo.id, {
          ownerId,
          ownerKind,
          expectedRevision: state.revision,
        }),
      "Moved to-do",
    );
  };

  const handleDropOnTodo = (target: TodoView) => {
    if (!dragTodoId || dragTodoId === target.id || !state || busy) return;
    const dragged = state.todos.find((t) => t.id === dragTodoId);
    setDragTodoId(null);
    if (!dragged) return;
    const sameCompletion = dragged.completed === target.completed;
    void runMutation(() =>
      moveTodo(dragged.id, {
        ownerId: target.ownerId,
        ownerKind: target.ownerKind,
        neighborId: sameCompletion ? target.id : null,
        side: "before",
        expectedRevision: state.revision,
      }),
    );
  };

  const handleUndo = () => {
    if (!state || busy || state.undoCount === 0) return;
    void runMutation(async () => {
      const res = await undoWorkstreamTodo(ws.id, {
        expectedRevision: state.revision,
        expectedUndoSeq: state.undoHeadSeq,
      });
      if (res.note) flash(res.note);
      return res;
    });
  };

  return (
    <section
      className={`todo-memo ${compact ? "compact" : ""}`}
      aria-label={`To-dos for ${focusOwnerId ? sections[0]?.label ?? ws.name : ws.name}`}
      data-todo-ws={ws.id}
      data-todo-revision={state?.revision ?? ""}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="todo-memo-head">
        <div className="todo-memo-title-wrap">
          <strong className="todo-memo-title">To-dos</strong>
          <span className="todo-memo-count">
            {visibleTotals.open} open · {visibleTotals.total} total
          </span>
        </div>
        <div className="todo-memo-controls">
          <button
            type="button"
            className="todo-undo-btn"
            disabled={busy || !state || state.undoCount === 0}
            onClick={handleUndo}
            title="Undo the last to-do edit in this workstream (up to 10 steps)"
          >
            ↶ Undo ({state?.undoCount ?? 0})
          </button>
          {onClose && (
            <button type="button" className="todo-close-btn" onClick={onClose} aria-label="Close to-dos">
              ×
            </button>
          )}
        </div>
      </div>

      {conflict && (
        <div className="todo-conflict" role="alert">
          <span>{conflict}</span>
          <button type="button" className="todo-reload-btn" onClick={() => void reload()}>
            Reload latest
          </button>
        </div>
      )}

      {loading ? (
        <p className="todo-empty">Loading to-dos…</p>
      ) : (
        <div className="todo-memo-body">
          {sections.every((s) => s.todos.length === 0) ? (
            <p className="todo-empty">No to-dos yet. Add one below.</p>
          ) : (
            sections.map((sec) => {
              if (sec.todos.length === 0 && !(sec.depth === 0 && sections.length === 1)) return null;
              return (
                <div
                  key={`${sec.ownerKind}:${sec.ownerId}`}
                  className={`todo-section depth-${Math.min(sec.depth, 3)}`}
                  style={{ marginLeft: sec.depth * 14 }}
                >
                  {(sec.depth > 0 || !compact) && (
                    <h4 className="todo-section-title">
                      {sec.label}
                      {sec.isDoneOwner && <span className="todo-owner-tag">done</span>}
                      {sec.isPendingOwner && <span className="todo-owner-tag">pending</span>}
                    </h4>
                  )}
                  <ul className="todo-list">
                    {sec.todos.map((todo) => {
                      const sameGroup = sec.todos.filter((t) => t.completed === todo.completed);
                      const idxInGroup = sameGroup.findIndex((t) => t.id === todo.id);
                      return (
                        <li
                          key={todo.id}
                          className={`todo-row ${todo.completed ? "done" : ""} ${dragTodoId === todo.id ? "dragging" : ""}`}
                          draggable={!busy}
                          onDragStart={() => setDragTodoId(todo.id)}
                          onDragEnd={() => setDragTodoId(null)}
                          onDragOver={(e) => {
                            if (dragTodoId && dragTodoId !== todo.id) e.preventDefault();
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            handleDropOnTodo(todo);
                          }}
                        >
                          <span className="todo-handle" aria-hidden="true" title="Drag to reorder">
                            ⠿
                          </span>
                          <label className="todo-item">
                            <input
                              type="checkbox"
                              checked={todo.completed}
                              disabled={busy}
                              onChange={() => handleToggle(todo)}
                            />
                            <span className="todo-text">{todo.body}</span>
                          </label>
                          <div className="todo-row-actions">
                            <button
                              type="button"
                              className="todo-mini-btn"
                              disabled={busy || idxInGroup <= 0}
                              aria-label={`Move "${todo.body}" up`}
                              title="Move up"
                              onClick={() => handleReorder(todo, sec.todos, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="todo-mini-btn"
                              disabled={busy || idxInGroup < 0 || idxInGroup >= sameGroup.length - 1}
                              aria-label={`Move "${todo.body}" down`}
                              title="Move down"
                              onClick={() => handleReorder(todo, sec.todos, 1)}
                            >
                              ↓
                            </button>
                            {ownerOptions.length > 1 && (
                              <select
                                className="todo-move-select"
                                aria-label={`Move "${todo.body}" to another idea`}
                                value={`${todo.ownerKind}:${todo.ownerId}`}
                                disabled={busy}
                                onChange={(e) => handleMoveToOwner(todo, e.target.value)}
                              >
                                {ownerOptions.map((opt) => (
                                  <option key={`${opt.ownerKind}:${opt.ownerId}`} value={`${opt.ownerKind}:${opt.ownerId}`}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            )}
                            <button
                              type="button"
                              className="todo-mini-btn danger"
                              disabled={busy}
                              aria-label={`Delete "${todo.body}"`}
                              title="Delete"
                              onClick={() => handleDelete(todo)}
                            >
                              ×
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })
          )}
        </div>
      )}

      <form className="todo-add-form" onSubmit={(e) => void handleAdd(e)}>
        <input
          type="text"
          className="todo-add-input"
          aria-label="New to-do"
          placeholder="Add a to-do…"
          maxLength={500}
          value={draftBody}
          disabled={busy || !state}
          onChange={(e) => setDraftBody(e.target.value)}
        />
        {!focusOwnerId && ownerOptions.length > 1 && (
          <select
            className="todo-owner-select"
            aria-label="To-do owner"
            value={selectedOwnerKey}
            disabled={busy || !state}
            onChange={(e) => setSelectedOwnerKey(e.target.value)}
          >
            {ownerOptions.map((opt) => (
              <option key={`${opt.ownerKind}:${opt.ownerId}`} value={`${opt.ownerKind}:${opt.ownerId}`}>
                {opt.label}
              </option>
            ))}
          </select>
        )}
        <button type="submit" className="todo-add-btn" disabled={busy || !state || !draftBody.trim()}>
          Add
        </button>
      </form>
    </section>
  );
}

export function AllTodosView({
  workstreams,
  ideas,
  todoCounts,
  flash,
}: {
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  todoCounts?: Record<string, { open: number; total: number; revision: string }>;
  flash: Flash;
}) {
  if (workstreams.length === 0) {
    return <p className="notice">No workstreams yet. Create a workstream to keep sticky-note to-dos.</p>;
  }
  return (
    <div className="all-todos-grid">
      {workstreams.map((ws) => (
        <div key={ws.id} className="all-todos-card">
          <h2 className="all-todos-name">{ws.name}</h2>
          <TodoMemo
            ws={ws}
            ideas={ideas.filter((i) => i.workstreamId === ws.id)}
            externalRevision={todoCounts?.[ws.id]?.revision ?? null}
            flash={flash}
          />
        </div>
      ))}
    </div>
  );
}
