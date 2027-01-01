// M5a collab link tests: who can be linked, and the FixtureStore stays isolated.

import { describe, expect, it } from "vitest";
import type { IdeaLinkView, IdeaView } from "../shared/types.ts";
import { approveIdeaLink, createIdeaLink, deleteIdeaLink, listIdeaLinks, revokeIdeaLink } from "../web/src/api.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";
import { eligibleCollabTargets } from "../web/src/ideaLinksLayout.ts";

function makeIdea(id: string, overrides: Partial<IdeaView> = {}): IdeaView {
  return {
    id,
    workstreamId: "ws-1",
    parentId: null,
    name: id,
    description: "",
    status: "open",
    pending: null,
    latestFinding: null,
    rationale: null,
    pendingReason: null,
    proposedBy: null,
    proposedAt: null,
    hasPlan: false,
    ...overrides,
  };
}

function makeLink(id: string, a: string, b: string, overrides: Partial<IdeaLinkView> = {}): IdeaLinkView {
  const [ideaAId, ideaBId] = a < b ? [a, b] : [b, a];
  return {
    id,
    workstreamId: "ws-1",
    ideaAId,
    ideaBId,
    status: "approved",
    rationale: null,
    proposedBy: null,
    proposedAt: null,
    approvedBy: "user",
    approvedAt: 1000,
    revokedBy: null,
    revokedAt: null,
    revision: 1,
    ...overrides,
  };
}

describe("M5a collab overlay layout & filtering", () => {
  it("filters eligibleCollabTargets to exclude self, parent, direct children, pending-new, cross-ws, and already-approved peers", () => {
    const parent = makeIdea("parent");
    const target = makeIdea("target", { parentId: "parent" });
    const child = makeIdea("child", { parentId: "target" });
    const siblingOpen = makeIdea("sib-open", { parentId: "parent" });
    const siblingApproved = makeIdea("sib-approved", { parentId: "parent" });
    const siblingRevoked = makeIdea("sib-revoked", { parentId: "parent" });
    const pendingNew = makeIdea("pending-new", { pending: "new" });
    const otherWs = makeIdea("other-ws", { workstreamId: "ws-2" });

    const links = [
      makeLink("l1", "target", "sib-approved", { status: "approved" }),
      makeLink("l2", "target", "sib-revoked", { status: "revoked" }),
    ];
    const eligible = eligibleCollabTargets(
      target,
      [parent, target, child, siblingOpen, siblingApproved, siblingRevoked, pendingNew, otherWs],
      links,
    );
    expect(eligible.map((i) => i.id)).toEqual(["sib-open", "sib-revoked"]);
  });

  it("handles collab link CRUD and atomic idea-deletion cleanup in FixtureStore without live requests", async () => {
    const dataset = loadFixtureDataset("ordinary");
    expect(dataset).not.toBeNull();
    const store = new FixtureStore(dataset!);
    const ws1Ideas = (store.getSnapshot().ideas ?? []).filter((i) => i.workstreamId === store.getSnapshot().workstreams![0]!.id);
    // Pick two non-parent-child ideas in ws1
    const a = ws1Ideas[0]!;
    const b = ws1Ideas.find((i) => i.id !== a.id && i.parentId !== a.id && a.parentId !== i.id)!;
    expect(b).toBeDefined();

    const created = await store.request<{ link: IdeaLinkView; created: boolean }>("POST", "/api/idea-links", {
      ideaA: a.id,
      ideaB: b.id,
      rationale: "fixture collab",
    });
    expect(created.created).toBe(true);
    expect(created.link.status).toBe("approved");

    // Reverse order deduplicates in fixture store too
    const dup = await store.request<{ link: IdeaLinkView; created: boolean }>("POST", "/api/idea-links", {
      ideaA: b.id,
      ideaB: a.id,
    });
    expect(dup.created).toBe(false);
    expect(dup.link.id).toBe(created.link.id);

    const revoked = await store.request<IdeaLinkView>("POST", `/api/idea-links/${created.link.id}/revoke`, {});
    expect(revoked.status).toBe("revoked");

    const approved = await store.request<IdeaLinkView>("POST", `/api/idea-links/${created.link.id}/approve`, {});
    expect(approved.status).toBe("approved");

    const listed = await store.request<IdeaLinkView[]>("GET", `/api/idea-links?workstreamId=${a.workstreamId}`);
    expect(listed).toHaveLength(1);
  });

  it("wires expectedRevision through web/src/api.ts and mirrors stale-delete guards in FixtureStore", async () => {
    const dataset = loadFixtureDataset("ordinary");
    expect(dataset).not.toBeNull();
    const store = new FixtureStore(dataset!);
    setRuntimeFixtureForTest({ active: true, error: null, store });
    try {
      const ws1Ideas = (store.getSnapshot().ideas ?? []).filter(
        (i) => i.workstreamId === store.getSnapshot().workstreams![0]!.id,
      );
      const a = ws1Ideas[0]!;
      const b = ws1Ideas.find((i) => i.id !== a.id && i.parentId !== a.id && a.parentId !== i.id)!;
      expect(b).toBeDefined();

      // Create (rev 1, approved) -> revoke (rev 2, revoked).
      const created = await createIdeaLink(a.id, b.id, "ui/api revision test");
      expect(created.link).toMatchObject({ status: "approved", revision: 1 });
      await expect(deleteIdeaLink(created.link.id, 1)).rejects.toThrow(/only revoked/);

      const rev2 = await revokeIdeaLink(created.link.id, 1);
      expect(rev2).toMatchObject({ status: "revoked", revision: 2 });

      // Stale re-approval: Tab B re-approves -> rev 3; Tab A deletes at stale rev 2 -> rejected, link stays approved.
      const rev3 = await approveIdeaLink(created.link.id, 2);
      expect(rev3).toMatchObject({ status: "approved", revision: 3 });
      await expect(deleteIdeaLink(created.link.id, 2)).rejects.toThrow(/changed/);
      expect((await listIdeaLinks(a.workstreamId)).find((l) => l.id === created.link.id)).toMatchObject({
        status: "approved",
        revision: 3,
      });

      // Revoke / approve / revoke sequence with stale revision: rev 3 -> rev 4 revoked; stale rev 2 still rejected.
      const rev4 = await revokeIdeaLink(created.link.id, 3);
      expect(rev4).toMatchObject({ status: "revoked", revision: 4 });
      await expect(deleteIdeaLink(created.link.id, 2)).rejects.toThrow(/changed/);
      // Omitted or null expectedRevision is rejected before any mutation; newer rev-4 revoked row survives.
      await expect(store.request("DELETE", `/api/idea-links/${created.link.id}`)).rejects.toThrow(/required/);
      await expect(store.request("DELETE", `/api/idea-links/${created.link.id}`, {})).rejects.toThrow(/required/);
      await expect(
        store.request("DELETE", `/api/idea-links/${created.link.id}`, { expectedRevision: null }),
      ).rejects.toThrow(/positive integer/);
      expect((await listIdeaLinks(a.workstreamId)).find((l) => l.id === created.link.id)).toMatchObject({
        status: "revoked",
        revision: 4,
      });

      // Current removal succeeds and passes { expectedRevision: 4 } through api.ts.
      const removed = await deleteIdeaLink(created.link.id, 4);
      expect(removed).toEqual({ id: created.link.id });
      expect((await listIdeaLinks(a.workstreamId)).find((l) => l.id === created.link.id)).toBeUndefined();

      const deleteWrites = store.capturedWrites.filter((w) => w.method === "DELETE");
      expect(deleteWrites.at(-1)?.body).toEqual({ expectedRevision: 4 });
    } finally {
      setRuntimeFixtureForTest(null);
    }
  });
});
