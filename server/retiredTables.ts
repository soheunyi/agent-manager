// Tables of two removed features: to-dos (`todos`, `workspace_undo`) and registered experiment logs
// (`experiment_log_sources`). Nothing adds or shows rows any more. The tables stay, because backups and hub pairing
// check for them and an earlier release can still open the same registry. Rows leave only with their project or agent.

import type { DatabaseSync } from "node:sqlite";

interface UndoTodo {
  owner_id: string;
  owner_kind: string;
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
    let parsed: { restore?: UndoTodo[]; removeIds?: string[] };
    try {
      parsed = JSON.parse(row.payload) as { restore?: UndoTodo[]; removeIds?: string[] };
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

export function migrateExperimentLogTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists experiment_log_sources (
      source_id     text primary key,
      workstream_id text not null,
      idea_id       text,
      host_id       text not null,
      root_id       text not null,
      rel_path      text not null,
      kind          text not null check (kind in ('text', 'metrics_jsonl')),
      label         text not null,
      created_at    integer not null,
      updated_at    integer not null,
      created_by    text not null
    );
    create index if not exists experiment_log_sources_ws
      on experiment_log_sources(workstream_id, created_at);
    create index if not exists experiment_log_sources_idea
      on experiment_log_sources(idea_id) where idea_id is not null;
    create unique index if not exists experiment_log_sources_unique
      on experiment_log_sources(workstream_id, host_id, root_id, rel_path, kind);
  `);
}

/** Called inside Registry.deleteWorkstream's transaction. */
export function deleteWorkstreamExperimentLogs(db: DatabaseSync, workstreamId: string): void {
  db.prepare("delete from experiment_log_sources where workstream_id = ?").run(workstreamId);
}

/**
 * Called inside Registry.deleteIdea's transaction (including rejecting a pending-new idea).
 * Detaches any experiment log source bound to the deleted idea so no dangling idea_id remains.
 */
export function detachIdeaExperimentLogs(db: DatabaseSync, ideaId: string, now = Date.now()): void {
  db.prepare("update experiment_log_sources set idea_id = null, updated_at = ? where idea_id = ?").run(now, ideaId);
}
