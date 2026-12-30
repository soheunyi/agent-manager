// Canonical undirected collab links between ideas in the same workstream (M5a).
// Stored in the additive `idea_links` table in registry.db, separate from M1b's To-do schema.
// Preserves the authoritative parent-child tree: collab links never alter `ideas.parent_id`.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { IDEA_LINK_STATUSES, type IdeaLinkStatus, type IdeaLinkView } from "../shared/types.ts";
import type { IdeaRow } from "./registry.ts";
import { RegistryError } from "./registryError.ts";

export const MAX_LINK_RATIONALE = 500;

export interface IdeaLinkRow {
  id: string;
  workstream_id: string;
  idea_a_id: string;
  idea_b_id: string;
  status: IdeaLinkStatus;
  rationale: string | null;
  proposed_by: string | null;
  proposed_at: number | null;
  approved_by: string | null;
  approved_at: number | null;
  revoked_by: string | null;
  revoked_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

/** Creates the additive `idea_links` table and canonical-pair unique index if missing. */
export function migrateIdeaLinkTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists idea_links (
      id             text primary key,
      workstream_id  text not null,
      idea_a_id      text not null,
      idea_b_id      text not null,
      status         text not null check (status in ('proposed', 'approved', 'revoked')),
      rationale      text,
      proposed_by    text,
      proposed_at    integer,
      approved_by    text,
      approved_at    integer,
      revoked_by     text,
      revoked_at     integer,
      revision       integer not null default 1,
      created_at     integer not null,
      updated_at     integer not null,
      check (idea_a_id < idea_b_id)
    );
    create unique index if not exists idea_links_pair on idea_links(idea_a_id, idea_b_id);
    create index if not exists idea_links_ws on idea_links(workstream_id, status);
  `);
}

/** Canonicalizes an undirected pair of idea IDs so (A, B) and (B, A) map to the same edge. */
export function canonicalIdeaPair(idea1: unknown, idea2: unknown): [string, string] {
  const a = typeof idea1 === "string" ? idea1.trim() : "";
  const b = typeof idea2 === "string" ? idea2.trim() : "";
  if (!a || !b) throw new RegistryError(400, "ideaA and ideaB are required");
  if (a === b) throw new RegistryError(400, "cannot link an idea to itself");
  return a < b ? [a, b] : [b, a];
}

/** Removes all collab links touching `ideaId` (called atomically when an idea is deleted or rejected). */
export function deleteIdeaLinksForIdea(db: DatabaseSync, ideaId: string): void {
  db.prepare("delete from idea_links where idea_a_id = ? or idea_b_id = ?").run(ideaId, ideaId);
}

/** Removes all collab links belonging to `workstreamId` (called atomically when a workstream is deleted). */
export function deleteWorkstreamIdeaLinks(db: DatabaseSync, workstreamId: string): void {
  db.prepare("delete from idea_links where workstream_id = ?").run(workstreamId);
}

function cleanRationale(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new RegistryError(400, "rationale must be a string");
  const trimmed = raw.trim();
  if (trimmed.length > MAX_LINK_RATIONALE) {
    throw new RegistryError(400, `rationale must be at most ${MAX_LINK_RATIONALE} characters`);
  }
  return trimmed || null;
}

export function toIdeaLinkView(row: IdeaLinkRow): IdeaLinkView {
  return {
    id: row.id,
    workstreamId: row.workstream_id,
    ideaAId: row.idea_a_id,
    ideaBId: row.idea_b_id,
    status: row.status,
    rationale: row.rationale ?? null,
    proposedBy: row.proposed_by ?? null,
    proposedAt: row.proposed_at ?? null,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
    revokedBy: row.revoked_by ?? null,
    revokedAt: row.revoked_at ?? null,
    revision: row.revision,
  };
}

export class IdeaLinkStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  getLink(id: string): IdeaLinkRow | undefined {
    return this.db.prepare("select * from idea_links where id = ?").get(id) as IdeaLinkRow | undefined;
  }

  /** Finds the canonical undirected link row between two idea IDs, regardless of argument order. */
  findPair(idea1: string, idea2: string): IdeaLinkRow | undefined {
    if (!idea1 || !idea2 || idea1 === idea2) return undefined;
    const [a, b] = idea1 < idea2 ? [idea1, idea2] : [idea2, idea1];
    return this.db
      .prepare("select * from idea_links where idea_a_id = ? and idea_b_id = ?")
      .get(a, b) as IdeaLinkRow | undefined;
  }

  listLinks(filter: { workstreamId?: string; status?: IdeaLinkStatus; ideaId?: string } = {}): IdeaLinkView[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workstreamId) {
      clauses.push("workstream_id = ?");
      params.push(filter.workstreamId);
    }
    if (filter.status) {
      if (!(IDEA_LINK_STATUSES as readonly string[]).includes(filter.status)) {
        throw new RegistryError(400, `status must be one of: ${IDEA_LINK_STATUSES.join(", ")}`);
      }
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.ideaId) {
      clauses.push("(idea_a_id = ? or idea_b_id = ?)");
      params.push(filter.ideaId, filter.ideaId);
    }
    const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
    const rows = this.db
      .prepare(`select * from idea_links ${where} order by created_at asc, id asc`)
      .all(...params) as unknown as IdeaLinkRow[];
    return rows.map(toIdeaLinkView);
  }

  /** Validates two non-root ideas belong to the same workstream, are approved, and are not already parent-child. */
  private validateEndpoints(idea1: unknown, idea2: unknown): { workstreamId: string; ideaA: IdeaRow; ideaB: IdeaRow } {
    const [aId, bId] = canonicalIdeaPair(idea1, idea2);
    const isRoot = (id: string) => Boolean(this.db.prepare("select 1 from workstreams where id = ?").get(id));
    if (isRoot(aId) || isRoot(bId)) {
      throw new RegistryError(400, "collab links connect two ideas, not the workstream root");
    }
    const ideaA = this.db.prepare("select * from ideas where id = ?").get(aId) as IdeaRow | undefined;
    const ideaB = this.db.prepare("select * from ideas where id = ?").get(bId) as IdeaRow | undefined;
    if (!ideaA || !ideaB) {
      throw new RegistryError(404, "unknown idea");
    }
    if (ideaA.workstream_id !== ideaB.workstream_id) {
      throw new RegistryError(403, "collab links must connect ideas in the same workstream");
    }
    if (ideaA.pending === "new" || ideaB.pending === "new") {
      throw new RegistryError(409, "cannot link an idea that is still waiting for the user's approval");
    }
    if (ideaA.parent_id === ideaB.id || ideaB.parent_id === ideaA.id) {
      throw new RegistryError(409, "these ideas are already connected by a canonical parent-child edge");
    }
    return { workstreamId: ideaA.workstream_id, ideaA, ideaB };
  }

  /**
   * User creates an immediately approved collab link (or deduplicates / promotes an existing canonical pair).
   * Never creates duplicate rows for (A, B) vs (B, A).
   */
  createApprovedLink(
    idea1: unknown,
    idea2: unknown,
    opts: { rationale?: unknown; by?: string; now?: number } = {},
  ): { link: IdeaLinkView; created: boolean } {
    const { workstreamId, ideaA, ideaB } = this.validateEndpoints(idea1, idea2);
    const rationale = cleanRationale(opts.rationale);
    const by = opts.by ?? "user";
    const now = opts.now ?? Date.now();
    const existing = this.findPair(ideaA.id, ideaB.id);
    if (existing) {
      if (existing.status === "approved") {
        return { link: toIdeaLinkView(existing), created: false };
      }
      const nextRationale = rationale ?? existing.rationale;
      const nextRev = existing.revision + 1;
      this.db
        .prepare(
          `update idea_links
              set status = 'approved',
                  rationale = ?,
                  approved_by = ?,
                  approved_at = ?,
                  revoked_by = null,
                  revoked_at = null,
                  revision = ?,
                  updated_at = ?
            where id = ?`,
        )
        .run(nextRationale, by, now, nextRev, now, existing.id);
      return { link: toIdeaLinkView(this.getLink(existing.id)!), created: false };
    }
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into idea_links
          (id, workstream_id, idea_a_id, idea_b_id, status, rationale, proposed_by, proposed_at, approved_by, approved_at, revoked_by, revoked_at, revision, created_at, updated_at)
         values (?, ?, ?, ?, 'approved', ?, null, null, ?, ?, null, null, 1, ?, ?)`,
      )
      .run(id, workstreamId, ideaA.id, ideaB.id, rationale, by, now, now, now);
    return { link: toIdeaLinkView(this.getLink(id)!), created: true };
  }

  /**
   * Agent proposes a collab link (waits for user approval).
   * Deduplicates undirected pairs: never duplicates (A, B)/(B, A) and never downgrades an approved link.
   */
  proposeLink(
    idea1: unknown,
    idea2: unknown,
    opts: { by: string; rationale?: unknown; now?: number },
  ): { link: IdeaLinkView; created: boolean } {
    const { workstreamId, ideaA, ideaB } = this.validateEndpoints(idea1, idea2);
    const rationale = cleanRationale(opts.rationale);
    const now = opts.now ?? Date.now();
    const existing = this.findPair(ideaA.id, ideaB.id);
    if (existing) {
      if (existing.status === "proposed" || existing.status === "approved") {
        return { link: toIdeaLinkView(existing), created: false };
      }
      // Revoked link re-proposed by an agent: returns to proposed for user review.
      const nextRationale = rationale ?? existing.rationale;
      const nextRev = existing.revision + 1;
      this.db
        .prepare(
          `update idea_links
              set status = 'proposed',
                  rationale = ?,
                  proposed_by = ?,
                  proposed_at = ?,
                  revoked_by = null,
                  revoked_at = null,
                  revision = ?,
                  updated_at = ?
            where id = ?`,
        )
        .run(nextRationale, opts.by, now, nextRev, now, existing.id);
      return { link: toIdeaLinkView(this.getLink(existing.id)!), created: false };
    }
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into idea_links
          (id, workstream_id, idea_a_id, idea_b_id, status, rationale, proposed_by, proposed_at, approved_by, approved_at, revoked_by, revoked_at, revision, created_at, updated_at)
         values (?, ?, ?, ?, 'proposed', ?, ?, ?, null, null, null, null, 1, ?, ?)`,
      )
      .run(id, workstreamId, ideaA.id, ideaB.id, rationale, opts.by, now, now, now);
    return { link: toIdeaLinkView(this.getLink(id)!), created: true };
  }

  /** User approves a proposed link or re-approves a revoked link. */
  approveLink(
    id: string,
    opts: { by?: string; expectedRevision?: number; now?: number } = {},
  ): IdeaLinkView {
    const row = this.getLink(id);
    if (!row) throw new RegistryError(404, "unknown idea link");
    if (opts.expectedRevision !== undefined && row.revision !== opts.expectedRevision) {
      throw new RegistryError(409, "idea link changed since the page showed it; look again");
    }
    const { workstreamId } = this.validateEndpoints(row.idea_a_id, row.idea_b_id);
    if (workstreamId !== row.workstream_id) {
      throw new RegistryError(409, "idea link endpoints no longer belong to the original workstream");
    }
    if (row.status === "approved") return toIdeaLinkView(row);
    const by = opts.by ?? "user";
    const now = opts.now ?? Date.now();
    this.db
      .prepare(
        `update idea_links
            set status = 'approved',
                approved_by = ?,
                approved_at = ?,
                revoked_by = null,
                revoked_at = null,
                revision = ?,
                updated_at = ?
          where id = ?`,
      )
      .run(by, now, row.revision + 1, now, id);
    return toIdeaLinkView(this.getLink(id)!);
  }

  /** User revokes an approved link or rejects a proposed link. */
  revokeLink(
    id: string,
    opts: { by?: string; expectedRevision?: number; now?: number } = {},
  ): IdeaLinkView {
    const row = this.getLink(id);
    if (!row) throw new RegistryError(404, "unknown idea link");
    if (opts.expectedRevision !== undefined && row.revision !== opts.expectedRevision) {
      throw new RegistryError(409, "idea link changed since the page showed it; look again");
    }
    if (row.status === "revoked") return toIdeaLinkView(row);
    const by = opts.by ?? "user";
    const now = opts.now ?? Date.now();
    this.db
      .prepare(
        `update idea_links
            set status = 'revoked',
                revoked_by = ?,
                revoked_at = ?,
                revision = ?,
                updated_at = ?
          where id = ?`,
      )
      .run(by, now, row.revision + 1, now, id);
    return toIdeaLinkView(this.getLink(id)!);
  }

  /** Permanently deletes a currently revoked link record when it matches the page's expected revision. */
  deleteLink(id: string, opts: { expectedRevision: number }): { id: string } {
    const expectedRevision = opts?.expectedRevision;
    if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new RegistryError(400, "expectedRevision must be a positive integer");
    }
    const row = this.getLink(id);
    if (!row) throw new RegistryError(404, "unknown idea link");
    if (row.revision !== expectedRevision) {
      throw new RegistryError(409, "idea link changed since the page showed it; look again");
    }
    if (row.status !== "revoked") {
      throw new RegistryError(409, "only revoked idea links can be removed");
    }
    const info = this.db
      .prepare("delete from idea_links where id = ? and status = 'revoked' and revision = ?")
      .run(id, expectedRevision);
    if (info.changes === 0) {
      if (!this.getLink(id)) throw new RegistryError(404, "unknown idea link");
      throw new RegistryError(409, "idea link changed since the page showed it; look again");
    }
    return { id };
  }
}
