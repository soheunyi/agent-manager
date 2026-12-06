// Pure hierarchy projection for M1b sticky-note To-do memos.
// Indentation is derived strictly from Agent Manager's canonical workstream/idea tree (no duplicate folder table).
// Any todo whose owner is missing from the live tree is excluded immediately.

import type { IdeaView, TodoOwnerKind, TodoView, WorkstreamView } from "./types.ts";

export interface TodoMemoSection {
  ownerId: string;
  ownerKind: TodoOwnerKind;
  label: string;
  depth: number;
  isDoneOwner: boolean;
  isPendingOwner: boolean;
  todos: TodoView[];
}

export interface TodoOwnerOption {
  ownerId: string;
  ownerKind: TodoOwnerKind;
  label: string;
  depth: number;
}

function sortTodos(list: TodoView[]): TodoView[] {
  return [...list].sort(
    (a, b) =>
      Number(a.completed) - Number(b.completed) ||
      a.position - b.position ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Projects a workstream's todos onto its live canonical workstream -> idea tree.
 * - Depth 0 is the workstream root.
 * - Depth 1..N are canonical ideas (parentId chains), preserving creation/list order.
 * - Done/dropped ideas are omitted when neither they nor their descendants hold any todos.
 * - Todos pointing at deleted/rejected owners are never emitted.
 */
export function projectWorkstreamTodoSections(
  ws: WorkstreamView,
  allIdeas: readonly IdeaView[],
  todos: readonly TodoView[],
  options: { focusOwnerId?: string | null } = {},
): TodoMemoSection[] {
  const wsIdeas = allIdeas.filter((i) => i.workstreamId === ws.id);
  const ideaById = new Map(wsIdeas.map((i) => [i.id, i]));
  const childrenOf = new Map<string, IdeaView[]>();
  const topIdeas: IdeaView[] = [];

  for (const idea of wsIdeas) {
    if (idea.parentId && ideaById.has(idea.parentId) && idea.parentId !== idea.id) {
      const list = childrenOf.get(idea.parentId) ?? [];
      list.push(idea);
      childrenOf.set(idea.parentId, list);
    } else {
      topIdeas.push(idea);
    }
  }

  const byOwner = new Map<string, TodoView[]>();
  for (const todo of todos) {
    if (todo.workstreamId !== ws.id) continue;
    const valid =
      todo.ownerKind === "workstream"
        ? todo.ownerId === ws.id
        : ideaById.has(todo.ownerId);
    if (!valid) continue;
    const key = `${todo.ownerKind}:${todo.ownerId}`;
    const list = byOwner.get(key) ?? [];
    list.push(todo);
    byOwner.set(key, list);
  }

  const subtreeHasTodo = (ideaId: string, seen: Set<string>): boolean => {
    if (seen.has(ideaId)) return false;
    seen.add(ideaId);
    if ((byOwner.get(`idea:${ideaId}`)?.length ?? 0) > 0) return true;
    for (const child of childrenOf.get(ideaId) ?? []) {
      if (subtreeHasTodo(child.id, seen)) return true;
    }
    return false;
  };

  const out: TodoMemoSection[] = [];
  const focus = options.focusOwnerId ?? null;

  const pushIdea = (idea: IdeaView, depth: number, visited: Set<string>): void => {
    if (visited.has(idea.id)) return;
    visited.add(idea.id);
    const ownTodos = sortTodos(byOwner.get(`idea:${idea.id}`) ?? []);
    const isDone = idea.status === "done" || idea.status === "dropped";
    const hasDescendantTodos = subtreeHasTodo(idea.id, new Set());
    if (isDone && ownTodos.length === 0 && !hasDescendantTodos && focus !== idea.id) {
      return;
    }
    if (ownTodos.length > 0 || focus === idea.id) {
      out.push({
        ownerId: idea.id,
        ownerKind: "idea",
        label: idea.name,
        depth,
        isDoneOwner: isDone,
        isPendingOwner: Boolean(idea.pending),
        todos: ownTodos,
      });
    }
    for (const child of childrenOf.get(idea.id) ?? []) {
      pushIdea(child, depth + 1, visited);
    }
  };

  if (focus && focus !== ws.id && ideaById.has(focus)) {
    // Focused on one idea: show that idea (depth 0) and its descendants indented beneath it.
    pushIdea(ideaById.get(focus)!, 0, new Set());
    return out;
  }

  out.push({
    ownerId: ws.id,
    ownerKind: "workstream",
    label: ws.name,
    depth: 0,
    isDoneOwner: false,
    isPendingOwner: false,
    todos: sortTodos(byOwner.get(`workstream:${ws.id}`) ?? []),
  });

  const visited = new Set<string>();
  for (const idea of topIdeas) {
    pushIdea(idea, 1, visited);
  }
  return out;
}

/** Flat indented list of valid todo owners for a workstream (for Add / Move pickers). */
export function workstreamTodoOwnerOptions(ws: WorkstreamView, allIdeas: readonly IdeaView[]): TodoOwnerOption[] {
  const wsIdeas = allIdeas.filter((i) => i.workstreamId === ws.id);
  const ideaById = new Map(wsIdeas.map((i) => [i.id, i]));
  const childrenOf = new Map<string, IdeaView[]>();
  const topIdeas: IdeaView[] = [];

  for (const idea of wsIdeas) {
    if (idea.parentId && ideaById.has(idea.parentId) && idea.parentId !== idea.id) {
      const list = childrenOf.get(idea.parentId) ?? [];
      list.push(idea);
      childrenOf.set(idea.parentId, list);
    } else {
      topIdeas.push(idea);
    }
  }

  const out: TodoOwnerOption[] = [
    { ownerId: ws.id, ownerKind: "workstream", label: `${ws.name} (Workstream root)`, depth: 0 },
  ];
  const visited = new Set<string>();
  const walk = (idea: IdeaView, depth: number): void => {
    if (visited.has(idea.id)) return;
    visited.add(idea.id);
    const prefix = depth > 1 ? `${"↳ ".padStart(depth * 2, " ")}` : "";
    const suffix = idea.status === "done" || idea.status === "dropped" ? ` (${idea.status})` : "";
    out.push({
      ownerId: idea.id,
      ownerKind: "idea",
      label: `${prefix}${idea.name}${suffix}`,
      depth,
    });
    for (const child of childrenOf.get(idea.id) ?? []) {
      walk(child, depth + 1);
    }
  };
  for (const idea of topIdeas) walk(idea, 1);
  return out;
}
