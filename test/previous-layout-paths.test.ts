// What only the previous layout could do, in the pages of today.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, IdeaLinkView, Snapshot } from "../shared/types.ts";
import { buildOverviewDataset } from "../web/src/fixtures/overviewFixtures.ts";
import { decisionRows } from "../web/src/overview/activityLog.ts";
import { FindChat } from "../web/src/overview/FindChat.tsx";
import { needsOf, type World } from "../web/src/overview/model.ts";
import { NeedDock, type NeedActions } from "../web/src/overview/NeedDock.tsx";
import { matchesRow, sessionGroups } from "../web/src/overview/sessions.ts";
import { SessionSheet } from "../web/src/overview/SessionSheet.tsx";

const NOW = 1_800_000_000_000;
const data = buildOverviewDataset(NOW);
const snapshot: Snapshot = data.snapshot;
const worldOf = (agents: AgentView[] = snapshot.agents, links: IdeaLinkView[] = []): World => {
  const workstreams = snapshot.workstreams!, ideas = snapshot.ideas!;
  return { agents, workstreams, ideas, places: placeIndex(agents, workstreams, ideas), triage: snapshot.triage, held: [], links, now: NOW };
};
const link = (over: Partial<IdeaLinkView> = {}): IdeaLinkView => ({
  id: "l1", workstreamId: "ws-birds", ideaAId: "i-priors", ideaBId: "i-student", status: "proposed", rationale: "They share a head.",
  proposedBy: "ag-main", proposedAt: NOW - 60_000, approvedBy: null, approvedAt: null, revokedBy: null, revokedAt: null, revision: 1, ...over,
});
const birds = snapshot.workstreams!.find((w) => w.id === "ws-birds")!;
const agent = (id: string): AgentView => snapshot.agents.find((a) => a.id === id)!;
const noop = () => {};

describe("a proposed link between agents", () => {
  const linkNeeds = (links: IdeaLinkView[]) => needsOf(birds, worldOf(undefined, links)).filter((n) => n.kind === "link");

  it("waits for the user until it is answered, in its own project only", () => {
    expect(linkNeeds([link()])).toMatchObject([{ id: "link:l1", names: ["Multi-label head with species co-occurrence priors", "Distil to a 4 MB student model"] }]);
    expect(linkNeeds([link({ status: "approved" }), link({ status: "revoked" }), link({ workstreamId: "ws-floods" })])).toEqual([]);
  });

  it("shows its reason with both answers, and who proposed it in Activity", () => {
    const needs = linkNeeds([link()]);
    const html = renderToStaticMarkup(createElement(NeedDock, { needs, notices: [], act: {} as NeedActions, inIdea: false, room: 3 }));
    expect(html).toContain("They share a head.");
    expect(html).toContain("Accept");
    expect(html).toContain("Reject");
    expect(decisionRows(needs, () => "Main")).toMatchObject([{ who: "Main", text: expect.stringContaining("Proposed a link between Multi-label head") }]);
  });
});

describe("All sessions", () => {
  const helper: AgentView = { ...agent("ag-main"), id: "ag-sub", key: "claude-app:ag-sub", title: "Read the logs", parentKey: agent("ag-main").key, parentSource: "claude-subagent" };
  const rows = (helpers?: boolean) => sessionGroups({ ...snapshot, agents: [...snapshot.agents, helper] }, worldOf([...snapshot.agents, helper]), helpers).flatMap((g) => g.rows);

  it("lists what apps started for themselves only when asked", () => {
    expect(rows().some((r) => r.key === helper.key)).toBe(false);
    expect(rows(true).filter((r) => r.helper).map((r) => r.key)).toEqual([helper.key]);
  });

  it("finds a session by every word of its title, agent, app or host", () => {
    const row = rows().find((r) => r.agent?.id === "ag-w-sweep")!;
    expect(matchesRow(row, "")).toBe(true);
    expect(matchesRow(row, "sweep codex")).toBe(true);
    expect(matchesRow(row, "SPECTRAL")).toBe(true);
    expect(matchesRow(row, "sweep antigravity")).toBe(false);
  });
});

describe("the sheet of one session", () => {
  const sheet = (a: AgentView, projects = snapshot.workstreams!) => renderToStaticMarkup(createElement(SessionSheet, {
    agent: a, world: worldOf([...snapshot.agents.filter((x) => x.key !== a.key), a]), projects, flash: noop, onClose: noop,
  }));

  it("has the output and a prompt for a pane, which stays shut while the agent waits for an answer", () => {
    expect(sheet(agent("ag-w-sweep"))).toContain("Output · ");
    expect(sheet(agent("ag-w-sweep"))).not.toMatch(/<textarea[^>]*disabled/);
    const blocked = sheet({ ...agent("ag-w-sweep"), status: "blocked" });
    expect(blocked).toMatch(/<textarea[^>]*disabled/);
    expect(blocked).toContain("waiting at an approval or question");
  });

  it("edits the task and note of any chat, without a pane for one in an app", () => {
    const html = sheet({ ...agent("ag-main"), roleNote: "Keep this one" });
    expect(html).toContain('value="Keep this one"');
    expect(html).toContain("Task");
    expect(html).not.toContain("Output · ");
  });

  it("offers a project only to a chat that has none, and not while the home hub holds the projects", () => {
    const loose: AgentView = { ...agent("ag-main"), id: "ag-loose", key: "claude-app:ag-loose", title: "Loose chat" };
    expect(sheet(loose)).toContain("Bird-call detection in noisy field recordings");
    expect(sheet(loose, null as never)).not.toContain("In no project");
    expect(sheet(agent("ag-main"))).not.toContain("In no project");
  });
});

it("Find a chat never sends without a click unless that is ticked", () => {
  const html = renderToStaticMarkup(createElement(FindChat, { workstreams: snapshot.workstreams!, draft: "Compare the priors", onDraft: noop, flash: noop }));
  expect(html).toContain("Compare the priors");
  expect(html).toMatch(/<input type="checkbox"\/>/);
  expect(html).toContain("Send at once if one chat clearly matches");
});
