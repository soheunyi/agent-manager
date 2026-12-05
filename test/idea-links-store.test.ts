// M5a store tests: additive `idea_links` table, canonical undirected deduplication,
// proposed/approved/revoked transitions, validation, atomic cleanup, and 0600 DB permissions.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalIdeaPair } from "../server/ideaLinks.ts";
import { Registry } from "../server/registry.ts";

const T0 = 1_800_000_000_000;
const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setupWorkstreams() {
  const reg = new Registry(":memory:");
  const ws1 = reg.createWorkstream("alpha", null, T0);
  const ws2 = reg.createWorkstream("beta", null, T0);
  const a = reg.addIdea(ws1.id, "Idea A", "desc A", "user", false, T0);
  const b = reg.addIdea(ws1.id, "Idea B", "desc B", "user", false, T0 + 1);
  const c = reg.addIdea(a.id, "Child C of A", "desc C", "user", false, T0 + 2);
  const pendingNew = reg.addIdea(ws1.id, "Pending New", "", "orch-1", true, T0 + 3);
  const otherWsIdea = reg.addIdea(ws2.id, "Other WS Idea", "", "user", false, T0 + 4);
  return { reg, ws1, ws2, a, b, c, pendingNew, otherWsIdea };
}

describe("idea_links canonical undirected store", () => {
  it("canonicalizes undirected pairs and enforces DB-level uniqueness and ordering", () => {
    const { reg, a, b } = setupWorkstreams();
    const [lo, hi] = canonicalIdeaPair(a.id, b.id);
    expect(canonicalIdeaPair(b.id, a.id)).toEqual([lo, hi]);
    expect(lo < hi).toBe(true);

    // Proposing (A, B) then (B, A) deduplicates to one canonical row.
    const first = reg.ideaLinks.proposeLink(a.id, b.id, { by: "orch-1", rationale: "shared schema", now: T0 + 10 });
    expect(first.created).toBe(true);
    expect(first.link).toMatchObject({
      ideaAId: lo,
      ideaBId: hi,
      status: "proposed",
      rationale: "shared schema",
      proposedBy: "orch-1",
      revision: 1,
    });

    const dup = reg.ideaLinks.proposeLink(b.id, a.id, { by: "orch-1", rationale: "duplicate", now: T0 + 20 });
    expect(dup.created).toBe(false);
    expect(dup.link.id).toBe(first.link.id);
    expect(reg.ideaLinks.listLinks()).toHaveLength(1);
    expect(reg.ideaLinks.findPair(a.id, b.id)?.id).toBe(first.link.id);
    expect(reg.ideaLinks.findPair(b.id, a.id)?.id).toBe(first.link.id);

    // Direct SQLite CHECK prevents inserting inverted pair (hi, lo).
    expect(() =>
      reg
        .getDatabase()
        .prepare(
          `insert into idea_links (id, workstream_id, idea_a_id, idea_b_id, status, revision, created_at, updated_at)
           values ('bad-order', ?, ?, ?, 'proposed', 1, 0, 0)`,
        )
        .run(a.workstream_id, hi, lo),
    ).toThrow();
  });

  it("supports proposed -> approved -> revoked -> approved and revoked -> proposed without downgrading approved", () => {
    const { reg, a, b } = setupWorkstreams();

    const proposed = reg.ideaLinks.proposeLink(a.id, b.id, { by: "agent-1", rationale: "sync metrics", now: T0 + 10 });
    expect(proposed.link.status).toBe("proposed");
    expect(proposed.link.revision).toBe(1);

    // Stale expectedRevision fails with 409.
    expect(() => reg.ideaLinks.approveLink(proposed.link.id, { expectedRevision: 99, now: T0 + 15 })).toThrow(/changed/);

    // User approves.
    const approved = reg.ideaLinks.approveLink(proposed.link.id, { expectedRevision: 1, now: T0 + 20 });
    expect(approved).toMatchObject({ status: "approved", approvedBy: "user", approvedAt: T0 + 20, revision: 2 });

    // Re-proposing an already-approved pair in reverse order does NOT downgrade it.
    const reproposeApproved = reg.ideaLinks.proposeLink(b.id, a.id, { by: "agent-1", now: T0 + 25 });
    expect(reproposeApproved.created).toBe(false);
    expect(reproposeApproved.link.status).toBe("approved");
    expect(reproposeApproved.link.revision).toBe(2);

    // Creating approved link on an already-approved pair is idempotent.
    const dupApproved = reg.ideaLinks.createApprovedLink(b.id, a.id, { now: T0 + 26 });
    expect(dupApproved.created).toBe(false);
    expect(dupApproved.link.id).toBe(approved.id);
    expect(dupApproved.link.revision).toBe(2);

    // User revokes.
    expect(() => reg.ideaLinks.revokeLink(approved.id, { expectedRevision: 1, now: T0 + 30 })).toThrow(/changed/);
    const revoked = reg.ideaLinks.revokeLink(approved.id, { expectedRevision: 2, now: T0 + 30 });
    expect(revoked).toMatchObject({ status: "revoked", revokedBy: "user", revokedAt: T0 + 30, revision: 3 });

    // Agent re-proposes revoked link -> returns to proposed (awaits user approval again).
    const reproposed = reg.ideaLinks.proposeLink(b.id, a.id, { by: "agent-2", rationale: "re-link needed", now: T0 + 40 });
    expect(reproposed.created).toBe(false);
    expect(reproposed.link).toMatchObject({
      id: approved.id,
      status: "proposed",
      proposedBy: "agent-2",
      rationale: "re-link needed",
      revokedBy: null,
      revision: 4,
    });

    // User createApprovedLink promotes proposed link to approved in place.
    const promoted = reg.ideaLinks.createApprovedLink(a.id, b.id, { now: T0 + 50 });
    expect(promoted.created).toBe(false);
    expect(promoted.link).toMatchObject({ id: approved.id, status: "approved", revision: 5 });
    expect(reg.ideaLinks.listLinks()).toHaveLength(1);
  });

  it("guards deleteLink against stale re-approval, revoke/approve/revoke sequences, and non-revoked rows while preserving current removal", () => {
    const { reg, a, b } = setupWorkstreams();

    // Create approved link at rev 1, revoke at rev 2.
    const created = reg.ideaLinks.createApprovedLink(a.id, b.id, { now: T0 + 10 }).link;
    expect(created).toMatchObject({ status: "approved", revision: 1 });

    // Refuses deleting an approved link even if expectedRevision matches rev 1.
    expect(() => reg.ideaLinks.deleteLink(created.id, { expectedRevision: 1 })).toThrow(/only revoked/);
    expect(reg.ideaLinks.getLink(created.id)?.status).toBe("approved");

    const rev2 = reg.ideaLinks.revokeLink(created.id, { expectedRevision: 1, now: T0 + 20 });
    expect(rev2).toMatchObject({ status: "revoked", revision: 2 });

    // Stale re-approval: Tab B re-approves to rev 3; Tab A tries deleting at stale rev 2 -> 409 conflict, link preserved.
    const rev3 = reg.ideaLinks.approveLink(created.id, { expectedRevision: 2, now: T0 + 30 });
    expect(rev3).toMatchObject({ status: "approved", revision: 3 });
    expect(() => reg.ideaLinks.deleteLink(created.id, { expectedRevision: 2 })).toThrow(/changed/);
    expect(reg.ideaLinks.getLink(created.id)).toMatchObject({ status: "approved", revision: 3 });

    // Revoke / approve / revoke sequence with stale revision: rev 3 -> revoked rev 4; stale rev 2 still rejected.
    const rev4 = reg.ideaLinks.revokeLink(created.id, { expectedRevision: 3, now: T0 + 40 });
    expect(rev4).toMatchObject({ status: "revoked", revision: 4 });
    expect(() => reg.ideaLinks.deleteLink(created.id, { expectedRevision: 2 })).toThrow(/changed/);
    expect(() => reg.ideaLinks.deleteLink(created.id, {} as { expectedRevision: number })).toThrow(/positive integer/);
    expect(() => reg.ideaLinks.deleteLink(created.id, { expectedRevision: null as unknown as number })).toThrow(/positive integer/);
    expect(reg.ideaLinks.getLink(created.id)).toMatchObject({ status: "revoked", revision: 4 });

    // Current revoked removal succeeds with matching expectedRevision 4.
    expect(reg.ideaLinks.deleteLink(created.id, { expectedRevision: 4 })).toEqual({ id: created.id });
    expect(reg.ideaLinks.getLink(created.id)).toBeUndefined();
    expect(() => reg.ideaLinks.deleteLink(created.id, { expectedRevision: 4 })).toThrow(/unknown idea link/);
  });

  it("rejects self-links, workstream roots, unknown ideas, cross-workstream pairs, pending-new ideas, and canonical parent-child pairs", () => {
    const { reg, ws1, a, b, c, pendingNew, otherWsIdea } = setupWorkstreams();

    expect(() => reg.ideaLinks.createApprovedLink(a.id, a.id)).toThrow(/itself/);
    expect(() => reg.ideaLinks.createApprovedLink(ws1.id, a.id)).toThrow(/workstream root/);
    expect(() => reg.ideaLinks.createApprovedLink(a.id, "00000000-0000-0000-0000-000000000000")).toThrow(/unknown idea/);
    expect(() => reg.ideaLinks.createApprovedLink(a.id, otherWsIdea.id)).toThrow(/same workstream/);
    expect(() => reg.ideaLinks.proposeLink(a.id, otherWsIdea.id, { by: "orch-1" })).toThrow(/same workstream/);
    expect(() => reg.ideaLinks.createApprovedLink(a.id, pendingNew.id)).toThrow(/waiting for the user's approval/);
    // Direct canonical parent <-> child (A <-> C) is already connected by the authoritative parent tree.
    expect(() => reg.ideaLinks.createApprovedLink(a.id, c.id)).toThrow(/canonical parent-child/);
    // Non-parent-child pair (B <-> C) in the same workstream succeeds.
    const valid = reg.ideaLinks.createApprovedLink(b.id, c.id, { now: T0 + 10 });
    expect(valid.created).toBe(true);
    expect(valid.link.status).toBe("approved");
    // Overlong rationale rejected.
    expect(() => reg.ideaLinks.createApprovedLink(a.id, b.id, { rationale: "x".repeat(501) })).toThrow(/at most 500/);
  });

  it("atomically cleans up collab links on idea deletion and workstream deletion without touching unrelated links", () => {
    const { reg, ws1, ws2, a, b, c, otherWsIdea } = setupWorkstreams();
    const otherWsIdea2 = reg.addIdea(ws2.id, "Other WS Idea 2", "", "user", false, T0 + 5);

    const linkAB = reg.ideaLinks.createApprovedLink(a.id, b.id, { now: T0 + 10 }).link;
    const linkBC = reg.ideaLinks.createApprovedLink(b.id, c.id, { now: T0 + 11 }).link;
    const linkWs2 = reg.ideaLinks.createApprovedLink(otherWsIdea.id, otherWsIdea2.id, { now: T0 + 12 }).link;

    // Deleting leaf C cleans up B<->C, keeps A<->B and ws2 link.
    reg.deleteIdea(c.id);
    expect(reg.ideaLinks.getLink(linkBC.id)).toBeUndefined();
    expect(reg.ideaLinks.getLink(linkAB.id)?.status).toBe("approved");
    expect(reg.ideaLinks.getLink(linkWs2.id)?.status).toBe("approved");

    // Deleting workstream ws1 cleans up A<->B, keeps ws2 link.
    reg.deleteWorkstream(ws1.id);
    expect(reg.ideaLinks.getLink(linkAB.id)).toBeUndefined();
    expect(reg.ideaLinks.listLinks({ workstreamId: ws1.id })).toHaveLength(0);
    expect(reg.ideaLinks.getLink(linkWs2.id)?.status).toBe("approved");
  });

  it("refuses deleting a parent idea with children without removing its collab links, and cleans up links on pending-new rejection", () => {
    const { reg, a, b, c, pendingNew } = setupWorkstreams();
    const linkAB = reg.ideaLinks.createApprovedLink(a.id, b.id, { now: T0 + 10 }).link;

    // A has child C, so deleteIdea(A) throws 409 and keeps link A<->B intact.
    expect(() => reg.deleteIdea(a.id)).toThrow(/sub-ideas/);
    expect(reg.ideaLinks.getLink(linkAB.id)?.status).toBe("approved");

    // Even if a legacy/orphaned link row existed for a pending-new idea, rejecting it cleans it up atomically.
    const [lo, hi] = canonicalIdeaPair(b.id, pendingNew.id);
    reg
      .getDatabase()
      .prepare(
        `insert into idea_links (id, workstream_id, idea_a_id, idea_b_id, status, revision, created_at, updated_at)
         values ('orphan-pending', ?, ?, ?, 'proposed', 1, ?, ?)`,
      )
      .run(b.workstream_id, lo, hi, T0 + 15, T0 + 15);
    expect(reg.resolveIdea(pendingNew.id, false, T0 + 20)).toBeNull();
    expect(reg.ideaLinks.getLink("orphan-pending")).toBeUndefined();
    expect(reg.ideaLinks.getLink(linkAB.id)?.status).toBe("approved");
  });

  it("sets strict 0600 permissions on disposable on-disk registry files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m5a-perm-"));
    tmpDirs.push(dir);
    const dbFile = path.join(dir, "registry.db");
    const reg = new Registry(dbFile);
    try {
      const mode = fs.statSync(dbFile).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      reg.close();
    }
  });
});
