// M4b additive durable registry store for registered experiment log sources (`experiment_log_sources`).
// Stores opaque UUID source metadata only; never stores raw log bodies in SQLite or snapshots.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  EXPERIMENT_LOG_BOUNDS,
  EXPERIMENT_LOG_KINDS,
  type ExperimentLogKind,
  type ExperimentLogSourceView,
} from "../shared/experimentMetrics.ts";
import { validateHostId, validateRelativeLogPath, validateRootId } from "./experimentRootsConfig.ts";
import { RegistryError } from "./registryError.ts";

export interface ExperimentLogSourceRow {
  source_id: string;
  workstream_id: string;
  idea_id: string | null;
  host_id: string;
  root_id: string;
  rel_path: string;
  kind: ExperimentLogKind;
  label: string;
  created_at: number;
  updated_at: number;
  created_by: string;
}

export interface RegisterExperimentLogRecordInput {
  workstreamId: string;
  ideaId?: string | null;
  hostId: string;
  rootId: string;
  relPath: string;
  kind: ExperimentLogKind;
  label?: string | null;
  createdBy: string;
  /** When true (agent-initiated registration), rejects pending-new ideas. */
  rejectPendingIdea?: boolean;
}

const VALID_KINDS = new Set<string>(EXPERIMENT_LOG_KINDS);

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

function rowToView(row: ExperimentLogSourceRow): ExperimentLogSourceView {
  return {
    sourceId: row.source_id,
    workstreamId: row.workstream_id,
    ideaId: row.idea_id,
    hostId: row.host_id,
    rootId: row.root_id,
    relPath: row.rel_path,
    kind: row.kind,
    label: row.label,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
  };
}

export class ExperimentLogStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private assertWorkstreamExists(workstreamId: string): void {
    const row = this.db.prepare("select id from workstreams where id = ?").get(workstreamId) as
      | { id: string }
      | undefined;
    if (!row) throw new RegistryError(404, "unknown workstream");
  }

  getSource(sourceId: string): ExperimentLogSourceView | null {
    const row = this.db
      .prepare("select * from experiment_log_sources where source_id = ?")
      .get(sourceId) as ExperimentLogSourceRow | undefined;
    return row ? rowToView(row) : null;
  }

  listForWorkstream(workstreamId: string): ExperimentLogSourceView[] {
    this.assertWorkstreamExists(workstreamId);
    const rows = this.db
      .prepare(
        "select * from experiment_log_sources where workstream_id = ? order by created_at asc, source_id asc",
      )
      .all(workstreamId) as unknown as ExperimentLogSourceRow[];
    return rows.map(rowToView);
  }

  registerSource(input: RegisterExperimentLogRecordInput, now = Date.now()): ExperimentLogSourceView {
    this.assertWorkstreamExists(input.workstreamId);

    const hostCheck = validateHostId(input.hostId);
    if (!hostCheck.ok) throw new RegistryError(400, hostCheck.reason);

    const rootCheck = validateRootId(input.rootId);
    if (!rootCheck.ok) throw new RegistryError(400, rootCheck.reason);

    const relCheck = validateRelativeLogPath(input.relPath);
    if (!relCheck.ok) throw new RegistryError(400, relCheck.reason);

    if (typeof input.kind !== "string" || !VALID_KINDS.has(input.kind)) {
      throw new RegistryError(400, `kind must be one of: ${EXPERIMENT_LOG_KINDS.join(", ")}`);
    }
    const kind = input.kind as ExperimentLogKind;

    let ideaId: string | null = null;
    if (input.ideaId !== undefined && input.ideaId !== null && input.ideaId !== "") {
      if (typeof input.ideaId !== "string") {
        throw new RegistryError(400, "ideaId must be a string or null");
      }
      const trimmedIdea = input.ideaId.trim();
      const idea = this.db
        .prepare("select id, workstream_id, pending from ideas where id = ?")
        .get(trimmedIdea) as { id: string; workstream_id: string; pending: string | null } | undefined;
      if (!idea) {
        throw new RegistryError(404, "unknown idea");
      }
      if (idea.workstream_id !== input.workstreamId) {
        throw new RegistryError(403, "idea does not belong to this workstream");
      }
      if (input.rejectPendingIdea && idea.pending === "new") {
        throw new RegistryError(403, "cannot bind experiment log to a pending-new idea");
      }
      ideaId = idea.id;
    }

    const fallbackLabel = relCheck.segments[relCheck.segments.length - 1] ?? relCheck.value;
    const rawLabel =
      typeof input.label === "string" && input.label.trim().length > 0 ? input.label.trim() : fallbackLabel;
    if (/[\x00-\x1f\x7f]/.test(rawLabel)) {
      throw new RegistryError(400, "label contains disallowed control characters");
    }
    if (rawLabel.length > EXPERIMENT_LOG_BOUNDS.maxLabelLength) {
      throw new RegistryError(400, `label must be at most ${EXPERIMENT_LOG_BOUNDS.maxLabelLength} characters`);
    }

    const createdBy = typeof input.createdBy === "string" && input.createdBy.trim() ? input.createdBy.trim() : "user";

    const existing = this.db
      .prepare(
        `select source_id from experiment_log_sources
         where workstream_id = ? and host_id = ? and root_id = ? and rel_path = ? and kind = ?`,
      )
      .get(input.workstreamId, hostCheck.value, rootCheck.value, relCheck.value, kind) as
      | { source_id: string }
      | undefined;
    if (existing) {
      throw new RegistryError(409, "this experiment log source is already registered");
    }

    const sourceId = crypto.randomUUID();
    this.db
      .prepare(
        `insert into experiment_log_sources (
          source_id, workstream_id, idea_id, host_id, root_id, rel_path, kind, label,
          created_at, updated_at, created_by
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sourceId,
        input.workstreamId,
        ideaId,
        hostCheck.value,
        rootCheck.value,
        relCheck.value,
        kind,
        rawLabel,
        now,
        now,
        createdBy,
      );

    return {
      sourceId,
      workstreamId: input.workstreamId,
      ideaId,
      hostId: hostCheck.value,
      rootId: rootCheck.value,
      relPath: relCheck.value,
      kind,
      label: rawLabel,
      createdAt: now,
      updatedAt: now,
      createdBy,
    };
  }

  deleteSource(sourceId: string): ExperimentLogSourceView {
    const existing = this.getSource(sourceId);
    if (!existing) throw new RegistryError(404, "unknown experiment log source");
    this.db.prepare("delete from experiment_log_sources where source_id = ?").run(sourceId);
    return existing;
  }
}
